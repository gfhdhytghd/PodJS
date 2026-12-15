package dev.podjs.runtime;

/** UI-thread mailbox for the primary axis. Unlike volume, distance is relative:
 * accumulate every turn, including reversals, until the next guest frame. */
final class PodCrownScroll {
    private boolean axisOnly;
    private double millidegrees;

    boolean axisOnly() { return axisOnly; }
    void setAxisOnly(boolean enabled) { axisOnly = enabled; }

    /** Signal the first whole unit in a frame. Retain fractional motion across frames. */
    boolean add(float degrees) {
        if (!Float.isFinite(degrees)) return false;
        boolean idle = Math.abs(millidegrees) < 1;
        millidegrees = Math.max(Integer.MIN_VALUE,
            Math.min(Integer.MAX_VALUE, millidegrees + degrees * 1000.0));
        return idle && Math.abs(millidegrees) >= 1;
    }

    int take() {
        int delta = (int) millidegrees;
        millidegrees -= delta;
        return delta;
    }

    void clear() { millidegrees = 0; }
    void reset() { clear(); axisOnly = false; }
}
