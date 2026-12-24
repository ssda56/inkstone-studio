package com.inkstone.mobile;

import android.app.Activity;
import android.os.Build;
import android.view.View;
import android.view.Window;
import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "InkstoneSystemBars")
public class SystemBarsPlugin extends Plugin {
    private static final String BARS_UNAVAILABLE = "SYSTEM_BARS_UNAVAILABLE";
    private static final String SYNC_FAILED = "SYSTEM_BARS_SYNC_FAILED";

    @PluginMethod
    public void sync(PluginCall call) {
        try {
            Activity activity = getActivity();
            if (activity == null) {
                reject(call, BARS_UNAVAILABLE);
                return;
            }
            activity.runOnUiThread(() -> {
                try {
                    applyBars(call);
                } catch (Exception failure) {
                    reject(call, SYNC_FAILED);
                }
            });
        } catch (Exception failure) {
            reject(call, SYNC_FAILED);
        }
    }

    private void applyBars(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            reject(call, BARS_UNAVAILABLE);
            return;
        }
        Window window = activity.getWindow();
        if (window == null) {
            reject(call, BARS_UNAVAILABLE);
            return;
        }
        View decorView = window.getDecorView();
        Bridge bridge = getBridge();
        if (decorView == null || bridge == null) {
            reject(call, BARS_UNAVAILABLE);
            return;
        }
        WebView webView = bridge.getWebView();
        if (webView == null) {
            reject(call, BARS_UNAVAILABLE);
            return;
        }
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
        if (controller == null) {
            reject(call, BARS_UNAVAILABLE);
            return;
        }
        boolean light = "cobalt".equals(call.getString("theme"));
        int color = light ? 0xFFEBF1F8 : 0xFF0B1210;
        // API 24–25 can only draw white navigation icons.
        int navColor = Build.VERSION.SDK_INT < 26 ? 0xFF0B1210 : color;
        window.setNavigationBarColor(navColor);
        if (Build.VERSION.SDK_INT >= 29) window.setNavigationBarContrastEnforced(false);
        // Android 15 enforces transparent gesture bars; paint the surface behind them.
        decorView.setBackgroundColor(color);
        webView.setBackgroundColor(color);
        controller.setAppearanceLightNavigationBars(light && Build.VERSION.SDK_INT >= 26);
        call.resolve();
    }

    private static void reject(PluginCall call, String code) {
        call.reject(code, code);
    }
}
