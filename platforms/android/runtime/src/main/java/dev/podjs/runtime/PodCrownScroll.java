package dev.podjs.runtime;

/** UI-thread mailbox for the primary axis. Unlike volume, distance is relative:
 * accumulate every turn, including reversals, until the next guest frame. */
final class PodCrownScroll {
    private boolean axisOnly;
    private double millidegrees;
    private long lastTurnMs = -1;

    /** Only the leading sample after a pause can bypass vsync. Track every
     * sample, including turns coalesced into an already scheduled frame. */
    boolean beginTurn(long uptimeMs) {
        boolean first = lastTurnMs < 0 || uptimeMs - lastTurnMs >= 100;
        lastTurnMs = uptimeMs;
        return axisOnly && first;
    }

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

    void clear() { millidegrees = 0; lastTurnMs = -1; }
    void reset() { clear(); axisOnly = false; }
}
