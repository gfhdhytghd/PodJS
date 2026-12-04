#include <android/bitmap.h>
#include <android/hardware_buffer.h>
#include <android/native_window_jni.h>
#include <android/surface_control.h>
#include <jni.h>
#include <linux/sync_file.h>
#include <sys/ioctl.h>
#include <unistd.h>
#include <algorithm>
#include <cstdio>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <unordered_map>

namespace {
struct Layer {
    ASurfaceControl* control;
    int width, height;
    ~Layer() { ASurfaceControl_release(control); }
};
struct Frame {
    int64_t sequence;
    int kind, position;
    int64_t submit;
    int fence = -1;
    bool complete = false;
    ~Frame() { if (fence >= 0) close(fence); }
};
struct Samples {
    std::mutex lock;
    std::deque<std::shared_ptr<Frame>> frames;
};
struct Ticket { std::shared_ptr<Samples> samples; std::shared_ptr<Frame> frame; };
struct Ring {
    ANativeWindow* window;
    ASurfaceTransaction* tx = ASurfaceTransaction_create();
    std::unordered_map<int,std::unique_ptr<Layer>> layers;
    std::shared_ptr<Samples> samples = std::make_shared<Samples>();
    explicit Ring(ANativeWindow* surface): window(surface) {}
    ~Ring() {
        for(const auto& item:layers) ASurfaceTransaction_reparent(tx,item.second->control,nullptr);
        ASurfaceTransaction_apply(tx);
        ASurfaceTransaction_delete(tx);
        ANativeWindow_release(window);
    }
};
constexpr int feedbackId = -1;
bool bindBuffer(Ring* ring, int id, AHardwareBuffer* buffer, const char* name) {
    if (ring->layers.count(id)) return true;
    auto* control = ASurfaceControl_createFromWindow(ring->window, name);
    if (!control) return false;
    AHardwareBuffer_Desc desc{};
    AHardwareBuffer_describe(buffer, &desc);
    ring->layers[id].reset(new Layer{control, int(desc.width), int(desc.height)});
    ASurfaceTransaction_setVisibility(ring->tx, control, ASURFACE_TRANSACTION_VISIBILITY_HIDE);
    ASurfaceTransaction_setBuffer(ring->tx, control, buffer, -1);
    ASurfaceTransaction_setBufferTransparency(ring->tx, control, ASURFACE_TRANSACTION_TRANSPARENCY_OPAQUE);
    ASurfaceTransaction_apply(ring->tx);
    return true;
}
void prepareFeedback(Ring* ring) {
    // A two-tone marker stays visible on either reading theme when no page
    // buffer can be retained. Allocate it once, before the first contact.
    AHardwareBuffer_Desc desc{};
    desc.width=24; desc.height=6; desc.layers=1;
    desc.format=AHARDWAREBUFFER_FORMAT_R8G8B8A8_UNORM;
    desc.usage=AHARDWAREBUFFER_USAGE_COMPOSER_OVERLAY|AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE|AHARDWAREBUFFER_USAGE_CPU_WRITE_RARELY;
    AHardwareBuffer* buffer=nullptr;
    if (AHardwareBuffer_allocate(&desc,&buffer)) return;
    AHardwareBuffer_describe(buffer,&desc);
    void* dst=nullptr;
    if (!AHardwareBuffer_lock(buffer,AHARDWAREBUFFER_USAGE_CPU_WRITE_RARELY,-1,nullptr,&dst)) {
        auto* pixels=static_cast<uint32_t*>(dst);
        for (unsigned y=0;y<desc.height;y++) for (unsigned x=0;x<desc.width;x++) {
            const bool border=x==0 || y==0 || x+1==desc.width || y+1==desc.height;
            pixels[y*desc.stride+x]=border?0xff161616:0xffeeeeee;
        }
        if (!AHardwareBuffer_unlock(buffer,nullptr)) bindBuffer(ring,feedbackId,buffer,"PodJS page feedback");
    }
    AHardwareBuffer_release(buffer);
}
void completed(void* data, ASurfaceTransactionStats* stats) {
    std::unique_ptr<Ticket> ticket(static_cast<Ticket*>(data));
    std::lock_guard guard(ticket->samples->lock);
    ticket->frame->fence = ASurfaceTransactionStats_getPresentFenceFd(stats);
    ticket->frame->complete = true;
}
int64_t presentTime(int fd) {
    if(fd<0) return 0;
    sync_file_info info{};
    if(ioctl(fd,SYNC_IOC_FILE_INFO,&info)||!info.num_fences||info.num_fences>32) return 0;
    sync_fence_info fences[32]{};
    info.sync_fence_info=reinterpret_cast<uintptr_t>(fences);
    if(ioctl(fd,SYNC_IOC_FILE_INFO,&info)) return 0;
    int64_t at=0;
    for(unsigned i=0;i<info.num_fences;i++) {
        if(fences[i].status!=1) return 0;
        at=std::max(at,static_cast<int64_t>(fences[i].timestamp_ns));
    }
    return at;
}
}
#define JNI_FN(n) Java_dev_podjs_runtime_PodRasterRing_##n
extern "C" JNIEXPORT jlong JNICALL JNI_FN(prepare)(JNIEnv* env,jclass,jobject bitmap,jint width,jint height,jint color) {
    AndroidBitmapInfo info{};
    if(AndroidBitmap_getInfo(env,bitmap,&info)||info.format!=ANDROID_BITMAP_FORMAT_RGBA_8888||
       width<=0||height<=0||width>info.width||height>info.height) return 0;
    AHardwareBuffer_Desc desc{};
    desc.width=width;desc.height=height;desc.layers=1;desc.format=AHARDWAREBUFFER_FORMAT_R8G8B8A8_UNORM;
    desc.usage=AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE|AHARDWAREBUFFER_USAGE_COMPOSER_OVERLAY|AHARDWAREBUFFER_USAGE_CPU_WRITE_RARELY;
    AHardwareBuffer* buffer=nullptr;
    if(AHardwareBuffer_allocate(&desc,&buffer)) return 0;
    AHardwareBuffer_describe(buffer,&desc);
    void *src,*dst;
    if(AndroidBitmap_lockPixels(env,bitmap,&src)) {AHardwareBuffer_release(buffer);return 0;}
    bool ok=!AHardwareBuffer_lock(buffer,AHARDWAREBUFFER_USAGE_CPU_WRITE_RARELY,-1,nullptr,&dst);
    if(ok){
        for(int y=0;y<height;y++){
            auto* input=static_cast<uint8_t*>(src)+y*info.stride;
            auto* output=static_cast<uint8_t*>(dst)+y*desc.stride*4;
            for(int x=0;x<width;x++,input+=4,output+=4){
                int remaining=255-input[3];
                for(int c=0;c<3;c++)output[c]=input[c]+(remaining*((color>>(16-8*c))&255)+127)/255;
                output[3]=255;
            }
        }
        ok=!AHardwareBuffer_unlock(buffer,nullptr);
    }
    AndroidBitmap_unlockPixels(env,bitmap);
    if(!ok){AHardwareBuffer_release(buffer);return 0;}
    return reinterpret_cast<jlong>(buffer);
}
extern "C" JNIEXPORT void JNICALL JNI_FN(release)(JNIEnv*,jclass,jlong ptr){AHardwareBuffer_release(reinterpret_cast<AHardwareBuffer*>(ptr));}
extern "C" JNIEXPORT jlong JNICALL JNI_FN(mount)(JNIEnv* env,jclass,jobject surface){
    auto* window=ANativeWindow_fromSurface(env,surface);
    if (!window) return 0;
    auto* ring=new Ring(window);
    prepareFeedback(ring);
    return reinterpret_cast<jlong>(ring);
}
extern "C" JNIEXPORT jboolean JNICALL JNI_FN(bind)(JNIEnv*,jclass,jlong ptr,jint id,jlong source){
    auto* ring=reinterpret_cast<Ring*>(ptr);
    return bindBuffer(ring,id,reinterpret_cast<AHardwareBuffer*>(source),"PodJS raster page");
}
extern "C" JNIEXPORT void JNICALL JNI_FN(drop)(JNIEnv*,jclass,jlong ptr,jint id){
    auto* ring=reinterpret_cast<Ring*>(ptr);
    auto it=ring->layers.find(id);if(it==ring->layers.end())return;
    ASurfaceTransaction_reparent(ring->tx,it->second->control,nullptr);
    ASurfaceTransaction_apply(ring->tx);ring->layers.erase(it);
}
extern "C" JNIEXPORT void JNICALL JNI_FN(display)(JNIEnv*,jclass,jlong ptr,jint current,jint other,jint dx,jlong seq,jint kind,jint pos,jboolean measure){
    auto* ring=reinterpret_cast<Ring*>(ptr);
    if (kind==3 && current==0) {
        if (!ring->layers.count(feedbackId)) return;
        current=feedbackId;
    }
    for(const auto& [id,layer]:ring->layers){
        bool visible=id==current||id==other;
        ASurfaceTransaction_setVisibility(ring->tx,layer->control,visible?ASURFACE_TRANSACTION_VISIBILITY_SHOW:ASURFACE_TRANSACTION_VISIBILITY_HIDE);
        if(!visible)continue;
        int x=id==current?dx:dx+(dx>0?-layer->width:layer->width);
        int y=0;
        if (id==feedbackId) {
            x=(ANativeWindow_getWidth(ring->window)-layer->width)/2+dx;
            y=ANativeWindow_getHeight(ring->window)*3/4;
        }
        ARect src{0,0,layer->width,layer->height},dst{x,y,x+layer->width,y+layer->height};
        ASurfaceTransaction_setGeometry(ring->tx,layer->control,src,dst,0);
    }
    if(measure&&kind){
        timespec ts{};clock_gettime(CLOCK_MONOTONIC,&ts);
        auto frame=std::make_shared<Frame>(Frame{seq,kind,pos,int64_t(ts.tv_sec)*1000000000+ts.tv_nsec});
        std::lock_guard guard(ring->samples->lock);
        if(ring->samples->frames.size()>=512)ring->samples->frames.pop_front();
        ring->samples->frames.push_back(frame);
        ASurfaceTransaction_setOnComplete(ring->tx,new Ticket{ring->samples,frame},completed);
    }
    ASurfaceTransaction_apply(ring->tx);
}
extern "C" JNIEXPORT void JNICALL JNI_FN(report)(JNIEnv* env,jclass,jlong ptr,jstring path){
    auto* ring=reinterpret_cast<Ring*>(ptr);
    const char* name=env->GetStringUTFChars(path,nullptr);
    FILE* file=fopen(name,"a");env->ReleaseStringUTFChars(path,name);if(!file)return;
    std::lock_guard guard(ring->samples->lock);
    auto& frames=ring->samples->frames;
    while(!frames.empty()&&frames.front()->complete){
        auto& f=*frames.front();
        fprintf(file,"%lld %d %d %lld %lld\n",(long long)f.sequence,f.kind,f.position,(long long)f.submit,(long long)presentTime(f.fence));
        frames.pop_front();
    }
    fclose(file);
}
extern "C" JNIEXPORT void JNICALL JNI_FN(unmount)(JNIEnv*,jclass,jlong ptr){delete reinterpret_cast<Ring*>(ptr);}
