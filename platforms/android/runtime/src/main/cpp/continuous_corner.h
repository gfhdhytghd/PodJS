#pragma once
#include <algorithm>

// Keep coefficients and monotonic inversion in sync with core/src/corner.rs
// and shaders/ui.frag. Native SwiftUI path fixtures guard the contour.
namespace podjs_geometry {
inline float cubic(const float* p,float t) {
  const float u=1.0f-t;
  return u*u*u*p[0]+3.0f*u*u*t*p[1]+3.0f*u*t*t*p[2]+t*t*t*p[3];
}
inline float continuousInset(float w,float h,float rx,float ry,float y) {
  constexpr float extent=1.5286649f;
  rx=std::min(std::max(rx,0.0f),w*0.5f);ry=std::min(std::max(ry,0.0f),h*0.5f);
  if(rx<=0.0f || ry<=0.0f) return 0.0f;
  const float ex=std::min(extent*rx,w*0.5f),ey=std::min(extent*ry,h*0.5f);
  const float dy=std::max(std::min(y,h-y),0.0f);
  if(dy>=ey)return 0.0f;
  if(dy<=0.0f)return ex;
  const float sx=ex/rx,sy=ey/ry;
  const float ax=std::clamp((sx-1.0f)/(extent-1.0f),0.0f,1.0f);
  const float ay=std::clamp((sy-1.0f)/(extent-1.0f),0.0f,1.0f);
  const float q=dy/ry;
  float px[4],py[4];
  if(q<0.0749114f) {
    const float x[]={sx,0.96f+0.12849f*ax,0.82f+0.048407f*ax,0.631494f};
    const float yv[]={0,0,0,0.0749114f};
    std::copy_n(x,4,px);std::copy_n(yv,4,py);
  } else if(q<0.631494f) {
    const float x[]={0.631494f,0.372824f,0.16906f,0.0749114f};
    const float yv[]={0.0749114f,0.16906f,0.372824f,0.631494f};
    std::copy_n(x,4,px);std::copy_n(yv,4,py);
  } else {
    const float x[]={0.0749114f,0,0,0};
    const float yv[]={0.631494f,0.82f+0.048407f*ay,0.96f+0.12849f*ay,sy};
    std::copy_n(x,4,px);std::copy_n(yv,4,py);
  }
  float lo=0,hi=1;
  for(int i=0;i<16;i++) {const float t=(lo+hi)*0.5f;if(cubic(py,t)<q)lo=t;else hi=t;}
  return rx*cubic(px,(lo+hi)*0.5f);
}
inline bool continuousContains(float w,float h,float rx,float ry,float x,float y) {
  if(x<0 || y<0 || x>=w || y>=h)return false;
  if(rx<=0 || ry<=0)return true;
  const float dx=std::min(x,w-x);
  if(dx>=std::min(1.5286649f*rx,w*0.5f))return true;
  return dx>=continuousInset(w,h,rx,ry,y);
}
}
