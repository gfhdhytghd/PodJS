#include "unused_snapshot_stubs.h"
#include "gpu_draw_list.h"
#include "process_memory_budget.h"
#include "vulkan_gpu.h"
#include <algorithm>
#include <bit>
#include <cmath>
#include <cassert>
#include <limits>
#include <string>
#include <vector>
static uint64_t revision = 3;
static bool truncated = false;
static uint8_t linearSampling = 0;
static bool textureAvailable = true;
static const PodTextureView *textureOverride = nullptr;
static bool runtimeFont=false;
static uint32_t mockCellW=1,mockCellH=1,mockGlyphCount=2;
static uint64_t mockEpoch=77;
static size_t fontReads=0;
static bool mockColorGlyph=false;
extern "C" int32_t pod_runtime_texture_for_handle(PodRuntime *, int32_t handle,
                                                  PodTextureView *out) {
  static const uint8_t px[] = {0, 1};
  static const uint8_t pal[1024] = {0, 0, 255, 255, 0, 255, 0, 128};
  if (handle != 0x10007 || !textureAvailable)
    return 1;
  if (textureOverride) { *out = *textureOverride; return 0; }
  *out = {handle, revision, px,  truncated ? 1u : 2u, 2,
          1,      5,        pal, sizeof(pal),         linearSampling};
  return 0;
}
extern "C" int32_t pod_runtime_font(PodRuntime *, uint32_t slot,
                                    PodFontView *out) {
  ++fontReads;
  // Two logical 1x1 cells, each a 2x2 coverage bitmap.
  static const uint8_t bits[] = {64, 128, 255, 32, 10, 20, 30, 40};
  if (slot != 2)
    return 1;
  *out = {2, mockCellW, mockCellH, 1, 1, 2, mockGlyphCount, bits, sizeof(bits)};
  return 0;
}
extern "C" uint64_t pod_runtime_font_epoch(PodRuntime *,uint32_t slot) {return runtimeFont&&slot==2?mockEpoch:0;}
extern "C" int32_t pod_runtime_glyph(PodRuntime *r,uint32_t slot,uint32_t glyph,PodGlyphView *out) {
  PodFontView f{};if(pod_runtime_font(r,slot,&f)||glyph>=f.glyph_count)return 1;
  if(mockColorGlyph&&glyph==3) {
    static const uint8_t rgba[]={217,23,91,255,217,23,91,255,217,23,91,255,217,23,91,255};
    *out={rgba,sizeof(rgba)};return 0;
  }
  if(mockCellW==1&&mockCellH==1&&glyph<2) {*out={f.bitmap+glyph*4,4};return 0;}
  static std::vector<uint8_t> bits;bits.assign(size_t(mockCellW)*mockCellH*4,uint8_t(glyph%255+1));*out={bits.data(),bits.size()};return 0;
}
static uint32_t xy(int x, int y) {
  return uint16_t(x) | (uint32_t(uint16_t(y)) << 16);
}
static uint32_t f32(float value) { return std::bit_cast<uint32_t>(value); }
int main() {
  auto *runtime = reinterpret_cast<PodRuntime *>(1);
  std::string error;
  GpuFrame frame;
  GpuDecodeCache cache;
  // Compare every palette entry, a zero run and a partial final group.
  // Both the index buffer and palette can start on unaligned addresses.
  {
    constexpr size_t count = 1059;
    std::vector<uint8_t> indices(count + 1), palette(1025);
    for (size_t i = 0; i < 256; ++i) {
      indices[17+i] = static_cast<uint8_t>(i);
      for (size_t c = 0; c < 4; ++c) palette[1+i*4+c] = uint8_t(i * 17 + c);
    }
    indices[count] = 253;
    PodTextureView view{0x10007, 20, indices.data()+1, count, count, 1, 5,
                        palette.data()+1, 1024, 0};
    textureOverride = &view;
    for (bool transparentZero : {false, true}) {
      if (transparentZero) std::fill_n(palette.data()+1, 4, 0);
      ++view.revision;
      GpuDecodeCache fresh;
      GpuImage image;
      assert(fresh.get(runtime, 0x10007, &image, &error));
      for (size_t i = 0; i < count; ++i)
        for (size_t c = 0; c < 4; ++c)
          assert((*image.texels)[i*4+c] == palette[1+indices[1+i]*4+c]);
    }
    // Unaligned palette, arbitrary alpha mapping, both transparent and
    // nonzero index zero, one colored entry, and a disabled format.
    GpuDecodeCache grayCache;
    grayCache.supportsGrayAlpha = true;
    for (bool transparentZero : {false,true}) {
      for (size_t i = 0; i < 256; ++i) {
        auto* color = palette.data() + 1 + 4*i;
        color[0] = color[1] = color[2] = uint8_t(i * 13 + 17);
        color[3] = uint8_t(255-i);
      }
      if (transparentZero) std::fill_n(palette.data()+1,4,0);
      ++view.revision;
      GpuImage full, packed;
      GpuDecodeCache portable;
      assert(portable.get(runtime,0x10007,&full,&error));
      assert(grayCache.get(runtime,0x10007,&packed,&error));
      assert(!full.grayAlpha && full.texels->size()==count*4);
      assert(packed.grayAlpha && packed.texels->size()==count*2);
      for (size_t i = 0; i < count; ++i)
        for (size_t c = 0; c < 4; ++c)
          assert((*packed.texels)[2*i+(c==3)] == (*full.texels)[4*i+c]);
      ++view.revision;
      ++palette[1+255*4+1];
      assert(grayCache.get(runtime,0x10007,&full,&error));
      assert(!full.grayAlpha && full.texels->size()==count*4);
      assert((*full.texels)[(16+255)*4+1] == palette[1+255*4+1]);
    }
    ++view.revision;
    view.palette_length = 1023;
    GpuImage invalid;
    assert(!grayCache.get(runtime,0x10007,&invalid,&error));
    textureOverride = nullptr;
  }

  auto decode = [&](const std::vector<uint32_t> &words, uint32_t scale = 2) {
    return decodeGpuDrawList(runtime, {words.data(), words.size(), 0, 0, 0},
                             scale, &frame, &cache, &error);
  };
  const std::vector<uint32_t> fractionalImage={14,0x10007,f32(10.5f),f32(14.25f),f32(18.5f),f32(22.25f),f32(0),f32(0),f32(1),f32(1),0x80ffffff};
  assert(decode(fractionalImage));assert(frame.primitives.size()==1&&frame.images.size()==1);
  const auto& fq=frame.primitives[0];assert(fq.subpixelCoverage&&!fq.linearCoverage);
  assert(fq.floatCoordinates[0]==21&&fq.floatCoordinates[1]==28.5f&&fq.floatCoordinates[2]==37&&fq.floatCoordinates[5]==44.5f);
  assert(fq.clip.x0==21&&fq.clip.y0==28&&fq.clip.x1==37&&fq.clip.y1==45);
  auto push=podjs_gpu::makePrimitivePush(fq,466,466,false);assert(push.xy2Mode[2]==6&&push.texInfo[3]==0&&std::bit_cast<float>(push.xy01[1])==28.5f);
  for(size_t n=1;n<fractionalImage.size();n++){std::vector<uint32_t> cut(fractionalImage.begin(),fractionalImage.begin()+n);assert(!decode(cut));}
  for(size_t index:{2u,3u,4u,5u,6u,7u,8u,9u}){auto bad=fractionalImage;bad[index]=f32(std::numeric_limits<float>::quiet_NaN());assert(!decode(bad));}
  auto emptyImage=fractionalImage;emptyImage[4]=emptyImage[2];assert(!decode(emptyImage));
  assert(decode({5, xy(4, 5), xy(2, 3), 1, xy(3, 4), xy(5, 6), 0xff112233, 6}));
  assert(frame.primitives.size() == 1 && frame.primitives[0].width == 10 &&
         frame.primitives[0].height == 12);
  assert(
      frame.primitives[0].clip.x0 == 8 && frame.primitives[0].clip.y0 == 10 &&
      frame.primitives[0].clip.x1 == 12 && frame.primitives[0].clip.y1 == 16);
  assert(decode({3, (2u << 16) | 2, 0xffabcdef, xy(1, 2), 0, xy(3, 4), 1}, 1));
  assert(frame.primitives.size() == 2 && frame.images.size() == 2);
  assert(frame.primitives[0].width == 1 &&
         frame.primitives[1].vertex[0].x == 3);
  assert(frame.images[0].width == 2 && (*frame.images[0].texels)[3] == 64 &&
         (*frame.images[1].texels)[3] == 10);
  // Extended transformed runs carry cell basis vectors, so each glyph lowers
  // to two textured triangles with both its position and bitmap rotated.
  assert(decode({12, (2u << 16) | 2, 0x80abcdef, xy(0, 2), xy(-4, 0), xy(10, 5),
                 0, xy(10, 8), 1},
                1));
  assert(frame.primitives.size() == 4 && frame.images.size() == 2);
  const auto &firstGlyphA = frame.primitives[0];
  const auto &firstGlyphB = frame.primitives[1];
  const auto filtered = podjs_gpu::makePrimitivePush(firstGlyphA, 466, 466, false);
  assert(filtered.texInfo[0] == 1 && filtered.texInfo[3] == 1);
  assert(firstGlyphA.type == GpuPrimitiveType::TexTri &&
         firstGlyphA.vertex[0].x == 10 && firstGlyphA.vertex[0].y == 5 &&
         firstGlyphA.vertex[1].x == 10 && firstGlyphA.vertex[1].y == 7 &&
         firstGlyphA.vertex[2].x == 6 && firstGlyphA.vertex[2].y == 7);
  assert(firstGlyphA.vertex[0].u == 0 && firstGlyphA.vertex[0].v == 0 &&
         firstGlyphA.vertex[1].u == 1 && firstGlyphA.vertex[1].v == 0 &&
         firstGlyphA.vertex[2].u == 1 && firstGlyphA.vertex[2].v == 1);
  assert(firstGlyphB.vertex[0].x == 10 && firstGlyphB.vertex[0].y == 5 &&
         firstGlyphB.vertex[1].x == 6 && firstGlyphB.vertex[1].y == 7 &&
         firstGlyphB.vertex[2].x == 6 && firstGlyphB.vertex[2].y == 5 &&
         firstGlyphB.vertex[2].u == 0 && firstGlyphB.vertex[2].v == 1);
  assert(firstGlyphA.vertex[0].color == 0x80abcdef &&
         frame.primitives[2].vertex[0].y == 8 &&
         frame.primitives[0].textureKey != frame.primitives[2].textureKey);
  auto glyphPixels = frame.images[0].texels;
  assert(decode({3, (1u << 16) | 2, 0xffffffff, xy(1, 2), 0}, 2));
  assert(frame.primitives[0].width == 2 && frame.images[0].texels == glyphPixels);
  const auto unscaled = podjs_gpu::makePrimitivePush(frame.primitives[0], 466, 466, false);
  assert(unscaled.texInfo[0] == 0 && unscaled.texInfo[3] == 0);
  // Half logical pixels must survive both decoding and Vulkan push packing.
  assert(decode({13, (1u << 16) | 2, 0xffffffff,
                 f32(1.25f), f32(0), f32(0), f32(1.5f),
                 f32(10.5f), f32(14.5f), 0}));
  assert(frame.primitives.size() == 1);
  const auto precise = podjs_gpu::makePrimitivePush(frame.primitives[0], 466, 466, false);
  assert(precise.xy2Mode[2] == 6);
  assert(std::bit_cast<float>(precise.xy01[0]) == 21.0f);
  assert(std::bit_cast<float>(precise.xy01[1]) == 29.0f);
  assert(std::bit_cast<float>(precise.xy01[2]) == 23.5f);
  assert(std::bit_cast<float>(precise.xy2Mode[1]) == 32.0f);
  assert(frame.primitives[0].clip.x1 == 24);
  assert(!decode({13, (1u << 16) | 2, 0xffffffff, f32(1), f32(0), f32(0), f32(1)}));
  assert(!decode({13, (1u << 16) | 2, 0xffffffff,
                 f32(1), f32(0), f32(0), f32(1), f32(NAN), f32(0), 0}));
  const std::vector<uint32_t> tex = {4, 0x10007,    xy(0, 0),   xy(2, 1),  0,
                                     0, 0x3f800000, 0x3f800000, 0xffffffff};
  assert(decode(tex));
  assert(frame.primitives[0].textureKey == ((1ull << 63) | 0x10007));
  assert(!frame.images[0].linear);
  const auto nearestImage = podjs_gpu::makePrimitivePush(frame.primitives[0], 466, 466, frame.images[0].linear);
  assert(nearestImage.texInfo[0] == 0 && nearestImage.texInfo[3] == 0);
  assert((*frame.images[0].texels)[2] == 255 &&
         (*frame.images[0].texels)[7] == 128);
  auto first = frame.images[0].texels;
  assert(decode(tex) && frame.images[0].texels == first);
  revision = 4;
  linearSampling = 1;
  assert(decode(tex) && frame.images[0].texels != first);
  assert(frame.images[0].revision == 4);
  assert(frame.images[0].linear);
  const auto linearImage = podjs_gpu::makePrimitivePush(frame.primitives[0], 466, 466, frame.images[0].linear);
  assert(linearImage.texInfo[0] == 1 && linearImage.texInfo[3] == 0);
  assert(decode(fractionalImage) && frame.images[0].linear);
  const auto scaledLinearImage = podjs_gpu::makePrimitivePush(frame.primitives[0], 466, 466, frame.images[0].linear);
  assert(scaledLinearImage.xy2Mode[2] == 6 && scaledLinearImage.texInfo[0] == 1 && scaledLinearImage.texInfo[3] == 0);
  const std::vector<uint32_t> tri = {
      8,          0x10007, xy(0, 0), 0, 0,          xy(2, 0),
      0x3f800000, 0,       xy(0, 2), 0, 0x3f800000, 0xffffffff};
  assert(decode(tri));
  assert(frame.images.size() == 1 &&
         frame.primitives[0].textureKey == ((1ull << 63) | 0x10007));
  assert(frame.primitives[0].clip.x1 == 4 && frame.primitives[0].clip.y1 == 4);
  revision = 5;
  truncated = true;
  assert(!decode(tex));
  truncated = false;
  assert(!decode({8, 0x10007}));
  assert(!decode({3, (1u << 16) | 2, 0xffffffff, xy(0, 0)}));
  assert(
      !decode({12, (1u << 16) | 2, 0xffffffff, xy(0, 1), xy(-1, 0), xy(0, 0)}));
  assert(!decode({9}) && error.find("unsupported") != std::string::npos);
  assert(!decode({10}));
  assert(!decode({6}));

  // Rounded bounds retain their original offscreen world geometry while the
  // hardware scissor uses the ancestor intersection. Every primitive records
  // the complete active rounded chain, including glyphs and textures.
  const std::vector<uint32_t> rounded = {5,
                                         xy(0, 0),
                                         xy(20, 20),
                                         11,
                                         xy(-5, -3),
                                         xy(20, 14),
                                         f32(8.0f),
                                         f32(4.0f),
                                         1,
                                         xy(-8, -8),
                                         xy(30, 30),
                                         0xffffffff,
                                         11,
                                         xy(2, 1),
                                         xy(8, 10),
                                         f32(3.0f),
                                         f32(5.0f),
                                         3,
                                         (1u << 16) | 2,
                                         0xffffffff,
                                         xy(3, 4),
                                         0,
                                         4,
                                         0x10007,
                                         xy(1, 1),
                                         xy(2, 1),
                                         0,
                                         0,
                                         f32(1),
                                         f32(1),
                                         0xffffffff,
                                         6,
                                         1,
                                         xy(0, 0),
                                         xy(20, 20),
                                         0xffffffff,
                                         6,
                                         1,
                                         xy(0, 0),
                                         xy(20, 20),
                                         0xffffffff,
                                         6};
  assert(decode(rounded, 2));
  assert(frame.primitives.size() == 5);
  assert(frame.primitives[0].roundedClipCount == 1);
  assert(frame.primitives[1].type == GpuPrimitiveType::GlyphRun &&
         frame.primitives[1].roundedClipCount == 2);
  assert(frame.primitives[2].type == GpuPrimitiveType::TexQuad &&
         frame.primitives[2].roundedClipCount == 2);
  assert(frame.primitives[3].roundedClipCount == 1);
  assert(frame.primitives[4].roundedClipCount == 0);
  assert(frame.primitives[1].roundedClipOffset == frame.primitives[2].roundedClipOffset);
  assert(frame.primitives[3].roundedClipOffset != frame.primitives[2].roundedClipOffset);
  assert(frame.roundedClips.size() == 4);
  assert(frame.primitives[0].clip.x0 == 0 && frame.primitives[0].clip.y0 == 0 &&
         frame.primitives[0].clip.x1 == 30 &&
         frame.primitives[0].clip.y1 == 22);
  const GpuRoundedClip outer = frame.roundedClips[0];
  assert(outer.x0 == -10 && outer.y0 == -6 && outer.x1 == 30 &&
         outer.y1 == 22 && outer.radiusX == 16 && outer.radiusY == 8);

  // These are physical pixel centers and match the shader's hard elliptical
  // corner equation. The horizontal and vertical radii are intentionally
  // unequal.
  const GpuRoundedClip ellipse{0, 0, 20, 12, 6, 3};
  assert(!gpuRoundedClipContainsPixel(ellipse, 0.5f, 0.5f));
  assert(gpuRoundedClipContainsPixel(ellipse, 5.5f, 0.5f));
  assert(gpuRoundedClipContainsPixel(ellipse, 10.5f, 0.5f));
  assert(!gpuRoundedClipContainsPixel(ellipse, 19.5f, 11.5f));
  assert(!gpuRoundedClipContainsPixel(ellipse, 20.5f, 6.5f));
  assert(!decode({11, xy(0, 0), xy(10, 10),
                  f32(std::numeric_limits<float>::quiet_NaN()), f32(2)}));
  assert(!decode({11, xy(0, 0), xy(10, 10), f32(-1), f32(2)}));
  assert(!decode({11, xy(0, 0), xy(10, 10), f32(2)}));

  // Releasing a texture must also release the decoded RGBA copy on the next
  // frame, even when no image is drawn in that frame.
  GpuDecodeCache releaseCache;
  GpuFrame releaseFrame;
  assert(decodeGpuDrawList(runtime, {tex.data(), tex.size(), 0, 0, 0}, 1,
                           &releaseFrame, &releaseCache, &error));
  std::weak_ptr<const std::vector<uint8_t>> releasedPixels =
      releaseFrame.images[0].texels;
  textureAvailable = false;
  const std::vector<uint32_t> rect = {1, xy(0, 0), xy(1, 1), 0xffffffff};
  assert(decodeGpuDrawList(runtime, {rect.data(), rect.size(), 0, 0, 0}, 1,
                           &releaseFrame, &releaseCache, &error));
  assert(releasedPixels.expired());
  runtimeFont=true;
  // Compare all RGBA channels, including padding and the unused background.
  // A color cell may join a gray page within a frame or in a later frame.
  {
    GpuDecodeCache reference, compact;
    compact.supportsGrayAlpha=true;
    mockColorGlyph=true;mockGlyphCount=4;
    auto pair=[&](std::vector<uint32_t> words,bool gray) {
      GpuFrame a,b;
      PodDrawList list{words.data(),words.size(),0,0,0};
      assert(decodeGpuDrawList(runtime,list,1,&a,&reference,&error));
      assert(decodeGpuDrawList(runtime,list,1,&b,&compact,&error));
      assert(a.images.size()==1 && b.images.size()==1);
      const auto& x=a.images[0];const auto& y=b.images[0];
      assert(!x.grayAlpha && y.grayAlpha==gray);
      assert(x.stableKey==y.stableKey && x.revision==y.revision);
      assert(y.pixelBytes()==y.texels->size());
      assert(x.pixelBytes()==y.pixelBytes()*(gray?2:1));
      for(size_t i=0;i<x.pixelBytes();++i) {
        const size_t at=gray?i/4*2+(i%4==3):i;
        assert(x.texels->at(i)==y.texels->at(at));
      }
      return y.texels;
    };
    const auto saved=pair({3,(1u<<16)|2,0xffffffff,xy(0,0),0},true);
    const auto first=*saved;
    const auto changed=pair({3,(2u<<16)|2,0xffffffff,xy(0,0),0,xy(1,0),1},true);
    const auto second=*changed;
    pair({3,(2u<<16)|2,0xffffffff,xy(0,0),0,xy(1,0),3},false);
    pair({3,(1u<<16)|2,0xffffffff,xy(0,0),2},false);
    assert(*saved==first && *changed==second);
    ++mockEpoch;
    pair({3,(2u<<16)|2,0xffffffff,xy(0,0),1,xy(1,0),3},false);
    ++mockEpoch;
    pair({3,(2u<<16)|2,0xffffffff,xy(0,0),3,xy(1,0),0},false);
    mockEpoch-=2;mockColorGlyph=false;mockGlyphCount=2;
  }
  assert(decode({3,(2u<<16)|2,0xffffffff,xy(0,0),0,xy(1,0),1}));
  assert(frame.images.size()==1&&frame.images[0].width==16&&frame.images[0].height==16);
  assert(frame.primitives[0].textureKey==frame.primitives[1].textureKey);
  assert(frame.images[0].revision==2&&frame.primitives[0].glyphOrigin==(1u|(1u<<16))&&frame.primitives[1].glyphOrigin==(5u|(1u<<16)));
  assert((*frame.images[0].texels)[(1*16+1)*4+3]==64&&(*frame.images[0].texels)[(1*16+5)*4+3]==10);
  assert((*frame.images[0].texels)[0*4+3]==64&&(*frame.images[0].texels)[(3*16+3)*4+3]==32);
  const auto pagePush=podjs_gpu::makePrimitivePush(frame.primitives[0],466,466,false);
  assert(pagePush.texInfo[3]==2&&std::bit_cast<uint32_t>(pagePush.screen[2])==(1u|(1u<<16))&&std::bit_cast<uint32_t>(pagePush.screen[3])==(2u|(2u<<16)));
  const auto snapshot=frame.images[0].texels;
  // One font view per run, one final page per frame, every glyph drawn.
  std::vector<uint32_t> repeated{3, (256u << 16) | 2, 0xffffffff};
  for (uint32_t i=0; i<256; ++i) repeated.insert(repeated.end(),{xy(i%16,i/16),i%2});
  fontReads=0;
  assert(decode(repeated));
  assert(fontReads==1);
  assert(frame.images.size()==1 && frame.images[0].texels==snapshot);
  assert(frame.primitives.size()==256);
  for (uint32_t i=0; i<256; ++i) {
    assert(frame.primitives[i].glyphOrigin==((i%2?5u:1u)|(1u<<16)));
    assert(frame.primitives[i].textureKey==frame.images[0].stableKey);
  }
  assert(decode({13,(1u<<16)|2,0xffffffff,f32(1),f32(0),f32(0),f32(1),f32(0),f32(0),1}));
  assert(frame.images[0].texels==snapshot&&frame.primitives[0].vertex[0].u==0&&frame.primitives[0].glyphOrigin==(5u|(1u<<16)));
  mockGlyphCount=3;
  assert(decode({3,(1u<<16)|2,0xffffffff,xy(0,0),2}));
  assert(frame.images[0].texels!=snapshot&&(*snapshot)[(1*16+9)*4+3]==0&&(*frame.images[0].texels)[(1*16+9)*4+3]==3);
  const auto oldKey=frame.images[0].stableKey;
  mockColorGlyph=true;mockGlyphCount=4;
  assert(decode({3,(2u<<16)|2,0x80332211,xy(0,0),0,xy(1,0),3}));
  assert(frame.primitives[0].type==GpuPrimitiveType::GlyphRun);
  assert(frame.primitives[0].vertex[0].color==0x80332211);
  assert(frame.primitives[1].type==GpuPrimitiveType::TexQuad);
  assert(frame.primitives[1].vertex[0].color==0x80ffffff);
  const auto colored=podjs_gpu::makePrimitivePush(frame.primitives[1],466,466,false);
  assert(colored.xy2Mode[2]==4&&colored.texInfo[3]==2);
  assert((*frame.images[0].texels)[(1*16+13)*4]==217);
  assert(decode({13,(1u<<16)|2,0x80332211,f32(1),f32(0),f32(0),f32(1),f32(0),f32(0),3}));
  for(const auto& primitive:frame.primitives)assert(primitive.vertex[0].color==0x80ffffff);
  mockColorGlyph=false;
  // System fonts can return different image sizes within the same epoch.
  // Emulate that with the host's glyph stub, then read both cached cells.
  ++mockEpoch;mockCellW=6;mockCellH=8;
  assert(decode({3,(1u<<16)|2,0xffffffff,xy(0,0),0}));
  const auto wide=frame.images.front();
  mockCellW=2;mockCellH=3;
  assert(decode({3,(1u<<16)|2,0xffffffff,xy(0,0),1}));
  assert(frame.images.front().stableKey==wide.stableKey);
  assert(frame.images.front().texels!=wide.texels);
  assert(decode({3,(2u<<16)|2,0xffffffff,xy(0,0),1,xy(4,0),0}));
  assert(frame.images.size()==1);
  assert(frame.primitives[0].glyphSize==(4u|(6u<<16)));
  assert(frame.primitives[1].glyphSize==(12u|(16u<<16)));
  assert(frame.primitives[0].width==4 && frame.primitives[1].width==12);
  for(const auto& g:frame.primitives) {
    const int x=g.glyphOrigin&65535,y=g.glyphOrigin>>16;
    const int w=g.glyphSize&65535,h=g.glyphSize>>16;
    for(int j=y-1;j<=y+h;j++)for(int i=x-1;i<=x+w;i++) {
      const size_t at=(j*wide.width+i)*4+3;
      assert((*frame.images[0].texels)[at]==(w==4?2:1));
      assert((*wide.texels)[at]==(w==4?0:1));
    }
  }
  mockCellW=mockCellH=32;mockGlyphCount=4096;++mockEpoch;
  auto glyphRun=[](uint32_t first,uint32_t count) {
    std::vector<uint32_t> run={3,(count<<16)|2,0xffffffff};
    for(uint32_t i=0;i<count;++i) {run.push_back(xy(int(i%10),int(i%10)));run.push_back(first+i);}return run;
  };
  {
    // Interleave color and alpha cells, small punctuation, tall ascenders
    // and wide clusters. Check the final pages, including every border
    // texel, after later cells have been inserted into the free space.
    constexpr uint32_t count=250;
    mockColorGlyph=true;
    auto width=[](uint32_t i) {return i==0?32u:i==3?1u:2+(i*37)%9;};
    auto height=[](uint32_t i) {return i==0?32u:i==3?1u:2+(i*73)%12;};
    for(uint32_t i=0;i<count;++i) {
      mockCellW=width(i);mockCellH=height(i);
      assert(decode(glyphRun(i,1)));
    }
    assert(decode(glyphRun(0,count)));
    assert(frame.primitives.size()==count && frame.images.size()>1);
    for(uint32_t i=0;i<count;++i) {
      const auto& g=frame.primitives[i];
      auto page=std::find_if(frame.images.begin(),frame.images.end(),
          [&](const GpuImage& image){return g.textureKey==image.stableKey;});
      assert(page!=frame.images.end());
      const uint32_t x=g.glyphOrigin&65535,y=g.glyphOrigin>>16;
      const uint32_t w=g.glyphSize&65535,h=g.glyphSize>>16;
      assert(w==2*width(i) && h==2*height(i));
      assert(x>0 && y>0 && x+w<page->width && y+h<page->height);
      assert(g.type==(i==3?GpuPrimitiveType::TexQuad:GpuPrimitiveType::GlyphRun));
      for(uint32_t r=y-1;r<=y+h;++r)for(uint32_t c=x-1;c<=x+w;++c) {
        const auto* p=page->texels->data()+(size_t(r)*page->width+c)*4;
        if(i==3)assert(p[0]==217 && p[1]==23 && p[2]==91 && p[3]==255);
        else assert(p[0]==255 && p[1]==255 && p[2]==255 && p[3]==i+1);
      }
    }
    mockColorGlyph=false;mockCellW=mockCellH=32;++mockEpoch;
  }
  for(uint32_t batch=0;batch<10;++batch) {
    assert(decode(glyphRun(batch*200,200)));assert(cache.glyphPageBytes()<=16*1024*1024);
    assert(frame.images[0].stableKey!=oldKey&&frame.images.size()<=14);
  }
  assert(cache.glyphPageCount()<=60);
  assert(!decode(glyphRun(0,2300))&&error=="active glyph pages exceed cache budget");
  assert(cache.glyphPageBytes()<=16*1024*1024);
  assert(decode(glyphRun(0,2))); // A failed oversized frame does not poison later frames.
  // Every submitted slot pins its pages, including stale font epochs. Cache
  // pressure may evict only pages outside the current decode and both flights.
  GpuDecodeCache flightCache;
  GpuFrame flightA, flightB, pressure;
  auto flightDecode = [&](uint32_t first, uint32_t count, GpuFrame *out) {
    auto words = glyphRun(first, count);
    return decodeGpuDrawList(runtime, {words.data(), words.size(), 0, 0, 0}, 2,
                             out, &flightCache, &error);
  };
  assert(flightDecode(0, 200, &flightA));
  flightCache.pinFrame(0, flightA.images);
  const auto pinnedA = flightA.images[0].stableKey;
  const auto snapshotA = flightA.images[0].texels;
  assert(flightDecode(200, 200, &flightB));
  flightCache.pinFrame(1, flightB.images);
  const auto pinnedB = flightB.images[0].stableKey;
  for (uint32_t batch = 2; batch < 10; ++batch) {
    assert(flightDecode(batch * 200, 200, &pressure));
    assert(flightCache.inFlight(pinnedA) && flightCache.inFlight(pinnedB));
    assert(flightCache.glyphPageBytes() <= 16 * 1024 * 1024);
  }
  assert(flightDecode(0, 1, &pressure));
  assert(pressure.images[0].stableKey == pinnedA &&
         pressure.images[0].texels == snapshotA);
  ++mockEpoch;
  flightCache.pruneStale(runtime);
  // Old epoch is retained until BOTH frames release it.
  flightCache.pinFrame(1, flightA.images);
  flightCache.releaseFrame(0);
  assert(flightCache.inFlight(pinnedA));
  flightCache.releaseFrame(1);
  flightCache.pruneStale(runtime);
  assert(!flightCache.inFlight(pinnedA) && flightCache.glyphPageCount() == 0);
  assert(flightDecode(0, 1, &pressure));
  assert(pressure.images[0].stableKey != pinnedA);

  // A refused color expansion must leave the old glyphs and their revision usable.
  mockCellW=mockCellH=1;mockColorGlyph=true;mockGlyphCount=4;
  auto& budget=podjs_memory::process;
  budget.configure(2048000000);
  GpuDecodeCache compactCache;
  compactCache.supportsGrayAlpha=true;
  const auto decodeOne=[&](uint32_t gid,GpuFrame& out) {
    const auto words=glyphRun(gid,1);
    return decodeGpuDrawList(runtime,{words.data(),words.size(),0,0,0},1,&out,&compactCache,&error);
  };
  GpuFrame gray, retry;
  assert(decodeOne(0,gray)&&gray.images[0].grayAlpha);
  budget.sample(budget.limit(),budget.sampleStart());
  assert(!decodeOne(3,retry)&&error=="memory_budget_deferred");
  assert(decodeOne(0,retry)&&retry.images[0].grayAlpha);
  assert(retry.images[0].texels==gray.images[0].texels&&retry.images[0].revision==gray.images[0].revision);
  budget.sample(45000000,budget.sampleStart());
  assert(decodeOne(3,retry)&&!retry.images[0].grayAlpha);
  assert(retry.images[0].revision==gray.images[0].revision+1);
}
