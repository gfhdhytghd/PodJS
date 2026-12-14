#include "process_memory_budget.h"
#include <new>
#include <sys/resource.h>
#include "render_thread.h"
#include <android/log.h>
#include <android/trace.h>
#include <chrono>

namespace {
double nowMs() { return std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count(); }
uint64_t nowNs() { return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch()).count(); }
}
RenderThread::RenderThread(ANativeWindow* window, uint32_t w, uint32_t h, uint32_t rw, uint32_t rh)
    : RenderThread(window, w, h, rw, rh, [](bool, size_t){}) {
  waitUntilReady();
}
RenderThread::RenderThread(ANativeWindow* window, uint32_t w, uint32_t h, uint32_t rw, uint32_t rh, InitTrace trace)
    : rasterBytes_(size_t{rw}*rh*4), worker_([this]{ run(); }), observer_([this]{ observeStalls(); }) {
  ANativeWindow_acquire(window);
  initialization_ = postControl([this, window, w, h, rw, rh, trace=std::move(trace)] {
    renderer_ = std::make_unique<VulkanRenderer>(window,w,h,rw,rh);
    ANativeWindow_release(window);
    valid_ = renderer_->valid();
    attached_ = window != nullptr;
    trace(valid_.load(), rasterBytes_);
  }, true);
}
bool RenderThread::waitUntilReady() {
  if (initialization_.valid()) initialization_.get();
  return valid();
}
bool RenderThread::ensureFallback() {
  if(fallback_)return true;
  auto& budget=podjs_memory::process;
  const bool limited=budget.limit()!=0;
  if(limited&&!budget.reserve(podjs_memory::Scratch,rasterBytes_))return false;
  std::unique_ptr<uint8_t[]> pixels(new(std::nothrow) uint8_t[rasterBytes_]);
  if(!pixels){if(limited)budget.cancel(podjs_memory::Scratch,rasterBytes_);return false;}
  fallbackGeneration_=limited?budget.commit(podjs_memory::Scratch,rasterBytes_):0;
  fallback_=std::move(pixels);fallbackCapacity_=rasterBytes_;return true;
}
void RenderThread::releaseFallback() {
  fallback_.reset();fallbackCapacity_=0;
  if(fallbackGeneration_)podjs_memory::process.release(podjs_memory::Scratch,rasterBytes_,fallbackGeneration_);
  fallbackGeneration_=0;
}
RenderThread::~RenderThread() {
  control([this] { renderer_.reset(); releaseFallback(); valid_=false; });
  {
    std::lock_guard lock(mutex_);
    stopping_=true;
  }
  wake_.notify_one();
  worker_.join();
  // Change the wait predicate under the observer's mutex: otherwise a notify
  // between its predicate check and wait could add a full 250ms to UI teardown.
  {std::lock_guard lock(healthMutex_);healthStopping_=true;}
  healthWake_.notify_one();observer_.join();
  const auto summary=health_.summary();
  __android_log_print(ANDROID_LOG_INFO,"PodWatchdog","lane=renderer summary=true stalls=%llu maxDelayMs=%llu logs=%llu",
      (unsigned long long)summary.stalls,(unsigned long long)(summary.delayNs/1000000),(unsigned long long)summary.logs);
}
void RenderThread::observeStalls(){
  std::unique_lock lock(healthMutex_);
  while(!healthWake_.wait_for(lock,std::chrono::milliseconds(250),[this]{return healthStopping_.load();})){
    lock.unlock();
    if(auto report=health_.observe(nowNs()))__android_log_print(ANDROID_LOG_WARN,"PodWatchdog",
        "lane=renderer phase=%s delayMs=%llu stalls=%llu logs=%llu",podjs_health::StallWatchdog::label(report->stage),
        (unsigned long long)(report->delayNs/1000000),(unsigned long long)report->stalls,(unsigned long long)report->logs);
    lock.lock();
  }
}
void RenderThread::control(std::function<void()> fn, bool cancelPending) {
  // A cancelled boot can destroy the host before its first frame. Never
  // overwrite a pending initialization or abandon its window reference.
  waitUntilReady();
  postControl(std::move(fn), cancelPending).get();
}
std::future<void> RenderThread::postControl(std::function<void()> fn, bool cancelPending) {
  auto ack=std::make_shared<std::promise<void>>();
  auto done=ack->get_future();
  std::unique_ptr<Frame> discarded;
  {
    std::lock_guard lock(mutex_);
    accepting_=false;preparedSlide_.reset();slide_.reset();slidePending_=false;
    warmSnapshot_.reset();warmHandles_.clear();
    if(cancelPending) { discarded=std::move(pending_); acceptedHash_=0; }
    command_=[this, ack, fn=std::move(fn)] {
      fn();
      {
        std::lock_guard lock(mutex_);
        accepting_=attached_ && !paused_ && valid_.load();
      }
      ack->set_value();
    };
    health_.stage(podjs_health::StallWatchdog::Stage::control,nowNs());
  }
  discarded.reset();
  wake_.notify_one();
  return done;
}
void RenderThread::replaceWindow(ANativeWindow* window,uint32_t w,uint32_t h) {
  if(window) ANativeWindow_acquire(window);
  control([&, window] {
    renderer_->replaceWindow(window,w,h);
    if(window) ANativeWindow_release(window);
    attached_=window!=nullptr;
    valid_=renderer_->valid();
  });
}
void RenderThread::setPaused(bool paused) {
  control([this,paused] {
    paused_=paused;
    if(paused) {renderer_->drain();if(podjs_memory::process.limit()){releaseFallback();renderer_->trimMemory();}}
    renderer_->invalidateContent();
    valid_=renderer_->valid();
  });
}
bool RenderThread::handoff(Snapshot snapshot,uint64_t sequence) {
  if(!snapshot) return false;
  PodDrawList list{};
  if(pod_render_snapshot_draw_list(snapshot.get(),&list)) return false;
  auto frame=std::make_unique<Frame>();
  frame->snapshot=std::move(snapshot); frame->sequence=sequence; frame->hash=list.content_hash;
  std::unique_ptr<Frame> discarded;
  {
    std::lock_guard lock(mutex_);
    if(!accepting_||slide_) return false;
    latestSequence_=sequence;
    if(pending_) ++replaced_;
    discarded=std::move(pending_);
    pending_=std::move(frame);
    health_.demand(nowNs());
    acceptedHash_=list.content_hash;
  }
  // Drop old revision/font pins promptly, outside the queue lock.
  discarded.reset();
  wake_.notify_one();
  return true;
}
void RenderThread::prepareSlide(Snapshot snapshot,int current,int previous,int next,int width) {
  std::shared_ptr<Slide> prepared;
  if(snapshot && valid() && current>=0 && (previous>=0||next>=0)){
    prepared=std::make_shared<Slide>();
    prepared->commands=pod_raster_slide_create(snapshot.get(),current,previous,next,width);
    if(prepared->commands)prepared->snapshot=std::move(snapshot);else prepared.reset();
  }
  std::lock_guard lock(mutex_);preparedSlide_=std::move(prepared);
}
void RenderThread::armSlide(bool active,int64_t periodNs,int64_t vsyncNs) {
  {
    std::lock_guard lock(mutex_);
    slidePeriodNs_=periodNs>=2'000'000 && periodNs<=100'000'000 ? periodNs : 0;
    slideVsyncNs_=vsyncNs>0 ? vsyncNs : nowNs();
  }
  if(active)wake_.notify_one();
}
bool RenderThread::beginSlide() {
  std::lock_guard lock(mutex_);
  if(!accepting_||!preparedSlide_)return false;
  pending_.reset();slide_=preparedSlide_;slidePending_=false;slideNextNs_=0;acceptedHash_=0;
  return true;
}
void RenderThread::moveSlide(int dx) {
  {std::lock_guard lock(mutex_);if(!slide_)return;slideX_=dx;slidePending_=true;}
  wake_.notify_one();
}
void RenderThread::endSlide() {
  {std::lock_guard lock(mutex_);slide_.reset();slidePending_=false;acceptedHash_=0;}
  wake_.notify_one();
}
void RenderThread::setWarmInput(bool active) {
  {std::lock_guard lock(mutex_);warmInput_=active;}
  wake_.notify_one();
}
void RenderThread::warmTextures(Snapshot snapshot,std::vector<int32_t> handles) {
  if(!snapshot || handles.size()>10)return;
  {
    std::lock_guard lock(mutex_);
    if(!accepting_)return;
    warmSnapshot_=std::move(snapshot);
    warmHandles_=std::move(handles);
  }
  wake_.notify_one();
}
RenderThread::Poll RenderThread::poll(uint64_t sequence) {
  std::lock_guard lock(mutex_);
  latestSequence_=sequence;
  Poll out{completed_,replaced_,sequence>=lastCompleted_ && lastCompleted_ ? sequence-lastCompleted_ : 0};
  out.preparedTextures.swap(completedWarm_);
  out.warmedChanged=warmedChanged_;warmedChanged_=false;
  completed_.count=0; replaced_=0;
  return out;
}
void RenderThread::traceCheckpoint(uint64_t id) {
  traceCheckpointId_=id;traceFrames_=8;
  Completion previous;
  {std::lock_guard lock(mutex_);previous=lastCompletion_;}
  __android_log_print(ANDROID_LOG_INFO,"PodRenderTiming","stage=priorSubmission checkpoint=%llu frame=%llu hash=%llu beginMonoMs=%.3f endMonoMs=%.3f gpu=%d cpu=%d",
      (unsigned long long)id,(unsigned long long)previous.sequence,(unsigned long long)previous.hash,previous.startedMonoMs,previous.finishedMonoMs,previous.gpu,previous.cpu);
}
void RenderThread::run() {
  // Match the Android display priority on hosts that grant it to an app.
  // The OS retains control over the scheduling policy and CPU affinity.
  if (getpriority(PRIO_PROCESS, 0) > -4) setpriority(PRIO_PROCESS, 0, -4);
  for(;;) {
    std::function<void()> command;
    std::unique_ptr<Frame> frame;
    Snapshot warm;std::vector<int32_t> handles;
    std::shared_ptr<Slide> slide;int dx=0;
    {
      std::unique_lock lock(mutex_);
      wake_.wait(lock,[this]{return stopping_||command_||pending_||slidePending_||(!slide_&&!warmInput_&&warmSnapshot_);});
      if(stopping_) return;
      if(command_) command=std::move(command_);
      else if(slidePending_){
        // The first MOVE is immediately eligible. Later coordinates replace
        // each other in the same hardware VSYNC interval, even when the UI
        // thread is occupied between ACTION_MOVE events.
        const auto now=nowNs();
        if(now<slideNextNs_){
          wake_.wait_for(lock,std::chrono::nanoseconds(slideNextNs_-now),
              [this]{return stopping_||command_||!slidePending_;});
          continue;
        }
        slide=slide_;dx=slideX_;slidePending_=false;
        if(slidePeriodNs_){
          const auto elapsed=now>=slideVsyncNs_?now-slideVsyncNs_:0;
          slideNextNs_=now+slidePeriodNs_-elapsed%slidePeriodNs_;
        }
      }
      else if(pending_)frame=std::move(pending_);
      else{warm=std::move(warmSnapshot_);handles=std::move(warmHandles_);}
    }
    if(command) {
      command();
      std::lock_guard lock(mutex_);health_.progress(nowNs(),bool(pending_)||bool(command_));
      continue;
    }
    if(slide){
      const bool tracing=ATrace_isEnabled();
      if(tracing)ATrace_beginSection("PodJS.rasterSlide.submit");
      PodDrawList list{};
      if(pod_raster_slide_update(slide->commands,dx,&list)==0 && renderer_->needsRedraw(list.content_hash))
        renderer_->submitDrawList(GpuResourceSource(slide->snapshot.get()),list,true);
      if(tracing)ATrace_endSection();
      continue;
    }
    if(warm){
      bool interrupted=false;
      std::vector<int32_t> ready;
      const bool submitted=renderer_->warmTextures(GpuResourceSource(warm.get()),handles,warmInput_,interrupted,ready);
      std::lock_guard lock(mutex_);
      if(interrupted && accepting_ && !warmSnapshot_){
        warmSnapshot_=std::move(warm);
        warmHandles_=std::move(handles);
      }else if(submitted){
        completedWarm_=std::move(ready);warmedChanged_=true;
      }
      continue;
    }
    health_.stage(podjs_health::StallWatchdog::Stage::render,nowNs());
    const double began=nowMs();
    Completion result{}; result.sequence=frame->sequence;result.hash=frame->hash;result.startedMonoMs=began;
    PodDrawList list{};
    pod_render_snapshot_draw_list(frame->snapshot.get(),&list);
    auto host=renderer_->beginHostFrame(frame->sequence);
    if(renderer_->needsRedraw(list.content_hash)) {
      result.gpu=renderer_->submitDrawList(GpuResourceSource(frame->snapshot.get()),list);
      const auto attempt=renderer_->lastSubmitPerf();
      result.perf=attempt;
      if (result.gpu && fallback_ && podjs_memory::process.limit())
        releaseFallback();
      if(!result.gpu && renderer_->valid() && ensureFallback()) {
        result.cpu=pod_render_snapshot_rgba(frame->snapshot.get(),VulkanRenderer::kRasterScale,fallback_.get(),rasterBytes_)==0 &&
            renderer_->submitRgba(fallback_.get(),rasterBytes_,list.content_hash);
        if(result.cpu) {
          result.perf=renderer_->lastSubmitPerf();
#define ADD(field) result.perf.field+=attempt.field
          ADD(decodeMs); ADD(uploadFenceMs); ADD(uploadMs); ADD(frameFenceMs); ADD(acquireMs);
          ADD(recordMs); ADD(queueSubmitMs); ADD(presentWaitMs);
#undef ADD
          result.perf.waitedForSlot|=attempt.waitedForSlot;
        }
      }
      if(!result.gpu && !result.cpu) acceptedHash_=0;
    }
    host.setFlags((int64_t{1}<<18) | (result.gpu ? int64_t{1}<<16 : 0) | (result.cpu ? int64_t{1}<<17 : 0));
    host.finish(result.gpu||result.cpu,0);
    result.finishedMonoMs=nowMs();result.totalMs=result.finishedMonoMs-began;
    valid_=renderer_->valid();
    glyphBytes_=renderer_->glyphPageBytes(); glyphPages_=renderer_->glyphPageCount();
    {
      std::lock_guard lock(mutex_);
      result.lagFrames=latestSequence_>=frame->sequence?latestSequence_-frame->sequence:0;
      lastCompleted_=frame->sequence;
      health_.progress(nowNs(),bool(pending_)||bool(command_));
      // Between host polls only executing+pending can complete. Lifecycle/debug
      // loops can run without polls; diagnostics history is explicitly bounded.
      completed_.push(result);lastCompletion_=result;
    }
    if(traceFrames_.load()>0){
      --traceFrames_;
      __android_log_print(ANDROID_LOG_INFO,"PodRenderTiming","stage=renderSubmitted checkpoint=%llu frame=%llu hash=%llu beginMonoMs=%.3f endMonoMs=%.3f totalMs=%.3f presentWaitMs=%.3f gpu=%d cpu=%d",
          (unsigned long long)traceCheckpointId_.load(),(unsigned long long)result.sequence,(unsigned long long)result.hash,result.startedMonoMs,result.finishedMonoMs,result.totalMs,result.perf.presentWaitMs,result.gpu,result.cpu);
    }
    __android_log_print(ANDROID_LOG_DEBUG,"PodJSRenderer",
        "frame seq=%llu hash=%llu words=%zu rendererTotalMs=%.2f gpuDecodeMs=%.2f textureUploadMs=%.2f "
        "frameFenceMs=%.2f acquireMs=%.2f gpuRecordMs=%.2f queueSubmitMs=%.2f presentWaitMs=%.2f "
        "gpuUploads=%u gpuUploadBytes=%llu frameSlot=%u inFlight=%u slotReuse=%d gpu=%d cpu=%d rendererLagFrames=%llu",
        (unsigned long long)result.sequence,(unsigned long long)list.content_hash,list.word_count,result.totalMs,result.perf.decodeMs,result.perf.uploadMs,
        result.perf.frameFenceMs,result.perf.acquireMs,result.perf.recordMs,result.perf.queueSubmitMs,result.perf.presentWaitMs,
        result.perf.uploadCount,(unsigned long long)result.perf.uploadBytes,result.perf.slotIndex,result.perf.inFlightFrames,
        result.perf.waitedForSlot,result.gpu,result.cpu,(unsigned long long)result.lagFrames);

  }
}
bool RenderThread::beginRendererTiming(uint32_t capacity) {
  bool ok=false; control([&]{ok=renderer_->beginRendererTiming(capacity);},false); return ok;
}
std::unique_ptr<podjs_gpu::RendererTimingTrace> RenderThread::endRendererTiming() {
  std::unique_ptr<podjs_gpu::RendererTimingTrace> trace;
  control([&]{trace=renderer_->endRendererTiming();},false); return trace;
}
VulkanRenderer::MemoryStats RenderThread::memoryStats() {
  VulkanRenderer::MemoryStats stats;
  control([&]{stats=renderer_->memoryStats();},false); return stats;
}
