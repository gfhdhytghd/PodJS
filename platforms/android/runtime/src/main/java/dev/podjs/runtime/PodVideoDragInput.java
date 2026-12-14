package dev.podjs.runtime;

import android.view.MotionEvent;

/** A JS-recognized pager can follow the current pointer on the UI thread.
 * Recognition, target identity, cancellation and commit remain with the pager. */
final class PodVideoDragInput {
    private int pointerId = -1;
    private float downX, downY, currentX, currentY;
    private boolean down, armed;

    boolean accept(MotionEvent event) { return accept(event, 1, 1); }

    boolean accept(MotionEvent event, float scaleX, float scaleY) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                pointerId = event.getPointerId(0);
                downX = currentX = event.getX(0) / scaleX;
                downY = currentY = event.getY(0) / scaleY;
                down = true; armed = false;
                return false;
            case MotionEvent.ACTION_MOVE:
                int index = event.findPointerIndex(pointerId);
                if (!down || event.getPointerCount() != 1 || index < 0) { disarm(); return false; }
                currentX = event.getX(index) / scaleX;
                currentY = event.getY(index) / scaleY;
                return armed;
            case MotionEvent.ACTION_POINTER_DOWN:
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                down = false; disarm();
                return false;
            default: return false;
        }
    }

    boolean arm() { armed = down; return armed; }
    boolean tracking() { return down && armed; }
    float distanceX() { return currentX - downX; }
    float distanceY() { return currentY - downY; }
    void disarm() { armed = false; }
}
