#include "touch_snapshot_queue.h"

#include <cassert>
#include <array>

static std::vector<PodTouch> point(float x) { return {{0, x, 10}}; }

int main() {
  TouchSnapshotQueue taps;
  assert(!taps.needsFrame());
  taps.submit(point(20));
  taps.submit({});
  assert(taps.needsFrame());
  assert(taps.nextFrame().size() == 1);  // DOWN survives an UP before vsync.
  assert(taps.needsFrame());  // The queued UP still needs its own frame.
  assert(taps.nextFrame().empty());
  assert(!taps.needsFrame());

  TouchSnapshotQueue drag;
  drag.submit(point(20));
  drag.submit(point(40));
  drag.submit(point(80));
  drag.submit({});
  assert(drag.nextFrame()[0].x == 20);  // First position is not coalesced.
  assert(drag.nextFrame()[0].x == 80);  // Only intermediate moves coalesce.
  assert(drag.nextFrame().empty());

  TouchSnapshotQueue terminal;
  terminal.submit(point(20));
  assert(terminal.nextFrame()[0].x==20);
  terminal.submit(point(120));  // UP endpoint when Android omitted every MOVE.
  terminal.submit({});
  terminal.submit(point(30));  // A new DOWN cannot overwrite that release.
  assert(terminal.nextFrame()[0].x==120);
  assert(terminal.nextFrame().empty());
  assert(terminal.nextFrame()[0].x==30);
  terminal.clear();
  assert(!terminal.needsFrame());

  TouchSnapshotQueue multitouch;
  multitouch.submit(point(20));
  std::array<PodTouch, 2> scratch{{{0, 20, 10}, {1, 30, 10}}};
  multitouch.submit(scratch);
  scratch = {{{0, 40, 10}, {1, 50, 10}}};
  multitouch.submit(scratch);
  scratch[1].x = 80;
  multitouch.submit(point(40));
  assert(multitouch.nextFrame().size() == 1);
  const auto& edge = multitouch.nextFrame();
  assert(edge.size() == 2 && edge[1].x == 30);
  assert(multitouch.nextFrame()[1].x == 50);
  assert(multitouch.nextFrame().size() == 1);
  multitouch.clear();
  assert(multitouch.nextFrame().empty());

  TouchSnapshotQueue repeated;
  std::array<PodTouch, PODJS_MAX_TOUCHES> many{};
  for (unsigned i = 0; i < many.size(); ++i) many[i].id = i;
  repeated.submit(many);
  repeated.nextFrame();
  for (int step = 1; step <= 1000; ++step) {
    many.back().x = step;
    repeated.submit(many);
    many.back().x = step + 0.5f;
    repeated.submit(many);
    const auto& frame = repeated.nextFrame();
    assert(frame.size() == many.size() && frame.back().x == step + 0.5f);
  }
  repeated.submit({});
  assert(repeated.nextFrame().empty() && !repeated.needsFrame());
}
