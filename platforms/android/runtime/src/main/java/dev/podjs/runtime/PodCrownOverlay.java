package dev.podjs.runtime;

import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.drawable.Drawable;
import android.os.SystemClock;
import android.util.Log;

/** Round watch volume feedback drawn at traversal, independent of guest frame load. */
final class PodCrownOverlay extends Drawable {
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path speaker = new Path();
    private int index = -1, percent;
    private String label;
    private long event;

    PodCrownOverlay() {
        speaker.moveTo(-5, -1.5f);
        speaker.lineTo(-3, -1.5f);
        speaker.lineTo(0, -4);
        speaker.lineTo(0, 4);
        speaker.lineTo(-3, 1.5f);
        speaker.lineTo(-5, 1.5f);
        speaker.close();
        paint.setTextAlign(Paint.Align.CENTER);
        paint.setTextSize(16);
        paint.setStrokeCap(Paint.Cap.ROUND);
    }

    void level(int value, int max, long time) {
        int next = Math.round(100f * value / Math.max(1, max));
        if (index == value && percent == next) return;
        index = value;
        percent = next;
        label = percent + "%";
        event = time;
        invalidateSelf();
    }

    private void arc(Canvas canvas, int color, float width, float r, float start, float sweep) {
        paint.setColor(color);
        paint.setStrokeWidth(width);
        canvas.drawArc(-r, -r, r, r, start, sweep, false, paint);
    }

    @Override public void draw(Canvas canvas) {
        int save = canvas.save();
        canvas.translate(getBounds().exactCenterX(), getBounds().exactCenterY());
        float scale = Math.min(getBounds().width(), getBounds().height()) / 233f;
        canvas.scale(scale, scale);
        paint.setStyle(Paint.Style.STROKE);
        arc(canvas, 0x73ffffff, 29, 99, -56, 35);
        arc(canvas, 0xf00e1012, 27.5f, 99, -56, 35);
        arc(canvas, 0x80b6b6b6, 1.5f, 110, -50, 26);
        if (percent > 0) arc(canvas, 0xffff6026, 1.5f, 110, -24, -.26f * percent);
        paint.setColor(0xfff5f5f5);
        paint.setStrokeWidth(1.2f);
        canvas.rotate(35);
        canvas.translate(0, -99);
        canvas.drawPath(speaker, paint);
        canvas.drawArc(-3, -3, 3, 3, -50, 100, false, paint);
        canvas.drawArc(-5, -5, 5, 5, -55, 110, false, paint);
        if (index == 0) canvas.drawLine(-5, -5, 5, 5, paint);
        canvas.translate(0, 99);
        canvas.rotate(21.5f);
        paint.setStyle(Paint.Style.FILL);
        canvas.drawText(label, 0, -99 - (paint.ascent() + paint.descent()) / 2, paint);
        canvas.restoreToCount(save);
        if (event != 0 && Log.isLoggable("PodCrown", Log.DEBUG)) {
            Log.d("PodCrown", "draw index=" + index + " event=" + event + " elapsed=" + (SystemClock.uptimeMillis()-event));
            event = 0;
        }
    }

    @Override public void setAlpha(int alpha) {}
    @Override public void setColorFilter(ColorFilter filter) { paint.setColorFilter(filter); }
    @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
}
