package com.inkstone.mobile;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import android.system.Os;
import java.io.File;

@CapacitorPlugin(name = "InkstoneVault")
public class InkstoneVaultPlugin extends Plugin {
    private static final String INVALID_SWAP_PATH = "INVALID_SWAP_PATH";
    private static final String ATOMIC_RENAME_FAILED = "ATOMIC_RENAME_FAILED";

    @PluginMethod
    public void replace(PluginCall call) {
        try {
            File data = getContext().getFilesDir();
            if (data == null) {
                reject(call, INVALID_SWAP_PATH);
                return;
            }
            File vaultRoot = new File(data, "inkstone-vault").getCanonicalFile();
            File notebooksRoot = new File(vaultRoot, "notebooks").getCanonicalFile();
            File assetsRoot = new File(vaultRoot, "assets").getCanonicalFile();
            File from = new File(data, call.getString("from", "")).getCanonicalFile();
            File to = new File(data, call.getString("to", "")).getCanonicalFile();
            if (!isAllowedTarget(notebooksRoot, assetsRoot, to)
                    || !from.isFile()
                    || !from.getParentFile().equals(to.getParentFile())
                    || !from.getName().startsWith(to.getName() + ".tmp-")) {
                reject(call, INVALID_SWAP_PATH);
                return;
            }
            Os.rename(from.getPath(), to.getPath());
            call.resolve();
        } catch (Exception failure) {
            reject(call, ATOMIC_RENAME_FAILED);
        }
    }

    private static boolean isAllowedTarget(File notebooksRoot, File assetsRoot, File target) {
        if (isWithin(notebooksRoot, target)) {
            return target.getName().endsWith(".md");
        }
        if (isWithin(assetsRoot, target)) {
            String name = target.getName();
            return name.endsWith(".png") || name.endsWith(".jpg")
                    || name.endsWith(".jpeg") || name.endsWith(".webp");
        }
        return false;
    }

    private static boolean isWithin(File root, File target) {
        return target.getPath().startsWith(root.getPath() + File.separator);
    }

    private static void reject(PluginCall call, String code) {
        call.reject(code, code);
    }
}
