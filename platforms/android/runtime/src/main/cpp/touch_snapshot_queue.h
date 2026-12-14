#pragma once

#include <algorithm>
#include <deque>
#include <span>
#include <utility>
#include <vector>

#include "podjs_runtime.h"

// Android can deliver a complete DOWN/UP tap between two Choreographer frames.
// Preserve changes in the active pointer set until the guest has seen each edge.
class TouchSnapshotQueue {
  using Points = std::span<const PodTouch>;

 public:
  void submit(Points next) {
    if (pending_.empty()) {
      if (sameTouches(current_, next)) return;
      enqueue(next);
      return;
    }
    auto& last = pending_.back();
    if (sameTouches(last, next)) return;
    if (sameIds(last, next)) {
      const auto& previous = pending_.size() == 1 ? current_ : pending_[pending_.size() - 2];
      if (sameIds(previous, last)) {
        // Repeated MOVE snapshots need only their newest coordinates.
        std::copy(next.begin(), next.end(), last.begin());
        return;
      }
      // The first snapshot after a pointer-set change is an edge; keep it.
    }
    enqueue(next);
  }

  const std::vector<PodTouch>& nextFrame() {
    if (!pending_.empty()) {
      spare_ = std::move(current_);
      current_ = std::move(pending_.front());
      pending_.pop_front();
    }
    return current_;
  }

  bool needsFrame() const { return !pending_.empty() || !current_.empty(); }

  void clear() {
    pending_.clear();
    current_.clear();
  }

 private:
  void enqueue(Points next) {
    // The JNI scratch space only lasts for this call. Keep each edge owned
    // by the queue and reuse the previous frame's allocation for the next MOVE.
    pending_.emplace_back(std::move(spare_));
    pending_.back().assign(next.begin(), next.end());
  }

  static bool sameIds(Points a, Points b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) if (a[i].id != b[i].id) return false;
    return true;
  }

  static bool sameTouches(Points a, Points b) {
    if (!sameIds(a, b)) return false;
    for (size_t i = 0; i < a.size(); ++i)
      if (a[i].x != b[i].x || a[i].y != b[i].y) return false;
    return true;
  }

  std::vector<PodTouch> current_;
  std::vector<PodTouch> spare_;
  std::deque<std::vector<PodTouch>> pending_;
};
