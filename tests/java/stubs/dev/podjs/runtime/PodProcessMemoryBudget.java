package dev.podjs.runtime;

/** Standalone javac fixture. The Android target uses the real process sampler. */
final class PodProcessMemoryBudget {
    private PodProcessMemoryBudget() {}
    static volatile boolean pressure;
    static boolean systemUnderPressure() { return pressure; }
}
