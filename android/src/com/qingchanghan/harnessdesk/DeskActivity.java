package com.qingchanghan.harnessdesk;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

public final class DeskActivity extends Activity {
    private URI server;
    private WebView web;
    private ValueCallback<Uri[]> picker;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        String saved = getPreferences(MODE_PRIVATE).getString("relay", "");
        if (saved.isEmpty()) pair();
        else connect(URI.create(saved), "");
    }

    private int dp(float v) { return Math.round(v * getResources().getDisplayMetrics().density); }
    private boolean night() {
        return (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
            == android.content.res.Configuration.UI_MODE_NIGHT_YES;
    }

    private static boolean isValidPairFragment(String frag) {
        if (frag == null || frag.isEmpty()) return false;
        String token = null, key = null;
        for (String pair : frag.split("&")) {
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String k = pair.substring(0, eq);
            String v = pair.substring(eq + 1);
            if ("t".equals(k) || "token".equals(k)) token = v;
            else if ("k".equals(k) || "key".equals(k)) key = v;
        }
        return token != null && token.length() >= 16 && key != null && key.length() >= 16;
    }

    /** First-run screen: connect to OneCode relay using Mac pairing link / token. */
    private void pair() {
        boolean dark = night();
        int ink = dark ? 0xFFEDEFF5 : 0xFF0F1729, muted = dark ? 0xFFADB5C4 : 0xFF5F6A7C;
        int paper = dark ? 0xFF0F1017 : 0xFFF6F7FA, card = dark ? 0xFF1A1D26 : 0xFFFFFFFF, accent = dark ? 0xFF94A3DB : 0xFF333D6B;
        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        scroll.setBackgroundColor(paper);
        scroll.setFillViewport(true);
        android.widget.LinearLayout column = new android.widget.LinearLayout(this);
        column.setOrientation(android.widget.LinearLayout.VERTICAL);
        column.setGravity(android.view.Gravity.CENTER_HORIZONTAL);
        column.setPadding(dp(24), dp(56), dp(24), dp(32));
        scroll.addView(column);

        android.widget.ImageView icon = new android.widget.ImageView(this);
        icon.setImageResource(getApplicationInfo().icon);
        icon.setClipToOutline(true);
        icon.setOutlineProvider(new android.view.ViewOutlineProvider() {
            @Override public void getOutline(android.view.View view, android.graphics.Outline outline) {
                outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), dp(18));
            }
        });
        column.addView(icon, new android.widget.LinearLayout.LayoutParams(dp(76), dp(76)));

        android.widget.TextView title = new android.widget.TextView(this);
        title.setText("连接 OneCode");
        title.setTextSize(24); title.setTextColor(ink); title.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(16), 0, dp(8)); title.setGravity(android.view.Gravity.CENTER);
        column.addView(title);

        android.widget.TextView intro = new android.widget.TextView(this);
        intro.setText("在手机上继续 Mac 和 SSH 开发机里的 Codex、DeepSeek Harness、Antigravity 与 Claude Code 会话与 Agent Team。");
        intro.setTextSize(14.5f); intro.setTextColor(muted); intro.setGravity(android.view.Gravity.CENTER);
        intro.setLineSpacing(0, 1.25f);
        column.addView(intro);

        android.widget.TextView steps = new android.widget.TextView(this);
        steps.setText("1  在 Mac 上打开 OneCode，点侧栏底部的 📱 手机图标\n2  点「复制完整配对链接」，发到这部手机后粘贴到下面");
        steps.setTextSize(13.5f); steps.setTextColor(ink); steps.setLineSpacing(dp(6), 1f);
        steps.setPadding(dp(16), dp(14), dp(16), dp(14));
        android.graphics.drawable.GradientDrawable stepsBg = new android.graphics.drawable.GradientDrawable();
        stepsBg.setColor(card); stepsBg.setCornerRadius(dp(14));
        steps.setBackground(stepsBg);
        android.widget.LinearLayout.LayoutParams stepsLp = new android.widget.LinearLayout.LayoutParams(-1, -2);
        stepsLp.topMargin = dp(24);
        column.addView(steps, stepsLp);

        EditText field = new EditText(this);
        field.setHint("https://…/#token=…&key=… 或 HD1.…");
        field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        field.setTextColor(ink); field.setHintTextColor(muted); field.setSingleLine(true);
        field.setTypeface(android.graphics.Typeface.DEFAULT);
        field.setPadding(dp(14), 0, dp(14), 0);
        android.graphics.drawable.GradientDrawable fieldBg = new android.graphics.drawable.GradientDrawable();
        fieldBg.setColor(card); fieldBg.setCornerRadius(dp(12)); fieldBg.setStroke(dp(1), dark ? 0xFF2A2E3A : 0xFFE3E6EC);
        field.setBackground(fieldBg);
        android.widget.LinearLayout.LayoutParams fieldLp = new android.widget.LinearLayout.LayoutParams(-1, dp(50));
        fieldLp.topMargin = dp(20);
        column.addView(field, fieldLp);

        android.widget.Button paste = new android.widget.Button(this);
        paste.setText("从剪贴板粘贴"); paste.setAllCaps(false); paste.setTextColor(accent);
        paste.setBackgroundColor(0x00000000);
        paste.setOnClickListener(v -> {
            ClipboardManager board = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (board != null && board.hasPrimaryClip() && board.getPrimaryClip().getItemCount() > 0) {
                CharSequence text = board.getPrimaryClip().getItemAt(0).coerceToText(this);
                if (text != null) field.setText(text.toString().trim());
            }
        });
        column.addView(paste, new android.widget.LinearLayout.LayoutParams(-2, dp(44)));

        android.widget.Button go = new android.widget.Button(this);
        go.setText("连接开发机"); go.setAllCaps(false); go.setTextColor(dark ? 0xFF0F1424 : 0xFFFFFFFF); go.setTextSize(16);
        android.graphics.drawable.GradientDrawable goBg = new android.graphics.drawable.GradientDrawable();
        goBg.setColor(accent); goBg.setCornerRadius(dp(14));
        go.setBackground(goBg);
        android.widget.LinearLayout.LayoutParams goLp = new android.widget.LinearLayout.LayoutParams(-1, dp(52));
        goLp.topMargin = dp(8);
        column.addView(go, goLp);

        android.widget.TextView note = new android.widget.TextView(this);
        note.setText("端到端 AES-256-GCM 加密，密钥仅保存在本机。");
        note.setTextSize(12); note.setTextColor(muted); note.setGravity(android.view.Gravity.CENTER);
        note.setPadding(0, dp(18), 0, 0);
        column.addView(note);

        go.setOnClickListener(v -> {
            try {
                String input = field.getText().toString().trim(), fragment;
                URI uri;
                if (input.startsWith("HD1.")) {
                    String[] parts = input.split("\\.", -1);
                    if (parts.length != 4) throw new IllegalArgumentException();
                    uri = URI.create(new String(Base64.decode(parts[1], Base64.URL_SAFE | Base64.NO_WRAP), StandardCharsets.UTF_8));
                    if (uri.getRawFragment() != null) throw new IllegalArgumentException();
                    fragment = "token=" + parts[2] + "&key=" + parts[3];
                } else {
                    uri = URI.create(input);
                    fragment = uri.getRawFragment();
                }
                if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null ||
                    !isValidPairFragment(fragment)) {
                    throw new IllegalArgumentException();
                }
                URI origin = new URI("https", null, uri.getHost(), uri.getPort(), "/", null, null);
                getPreferences(MODE_PRIVATE).edit().putString("relay", origin.toString()).apply();
                field.setText("");
                connect(origin, "#" + fragment);
            } catch (Exception e) {
                field.setError("配对链接格式无效，请从 Mac 端 OneCode 重新复制");
            }
        });
        setContentView(scroll);
    }

    private void connect(URI origin, String fragment) {
        server = origin;
        web = new WebView(this);
        web.setBackgroundColor(night() ? 0xFF0C0D11 : 0xFFF8F9FB);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        web.addJavascriptInterface(new Object() {
            @JavascriptInterface public void unpair() {
                runOnUiThread(() -> {
                    getPreferences(MODE_PRIVATE).edit().remove("relay").apply();
                    android.webkit.WebStorage.getInstance().deleteAllData();
                    if (web != null) { web.destroy(); web = null; }
                    pair();
                });
            }
            @JavascriptInterface public void haptic() {
                runOnUiThread(() -> {
                    if (web != null) web.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
                });
            }
            @JavascriptInterface public void copyText(String text) {
                runOnUiThread(() -> {
                    ClipboardManager board = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                    if (board != null && text != null) {
                        board.setPrimaryClip(ClipData.newPlainText("OneCode", text));
                    }
                });
            }
            @JavascriptInterface public void openExternal(String url) {
                runOnUiThread(() -> {
                    try {
                        if (url != null && (url.startsWith("https://") || url.startsWith("http://"))) {
                            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                        }
                    } catch (Exception ignored) {}
                });
            }
        }, "OneCodeNative");

        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!"GET".equals(request.getMethod()) || !"https".equals(uri.getScheme()) ||
                    !server.getRawAuthority().equalsIgnoreCase(uri.getEncodedAuthority())) return null;
                String path = uri.getEncodedPath();
                if ("/".equals(path) || path == null || path.isEmpty()) path = "/index.html";
                String mime;
                switch (path) {
                    case "/index.html": mime = "text/html"; break;
                    case "/mobile.js": case "/app.js": case "/transport.mjs": case "/conversation.mjs": case "/markdown.mjs":
                        mime = "text/javascript"; break;
                    case "/mobile.css": case "/style.css": mime = "text/css"; break;
                    case "/onecode-192.png": case "/onecode-512.png": mime = "image/png"; break;
                    case "/manifest.webmanifest": mime = "application/manifest+json"; break;
                    default: return null;
                }
                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-store");
                headers.put("X-Content-Type-Options", "nosniff");
                headers.put("Referrer-Policy", "no-referrer");
                headers.put("Content-Security-Policy",
                    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; frame-src 'self' blob:; object-src 'self' blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
                try {
                    return new WebResourceResponse(mime, mime.startsWith("image/") ? null : "UTF-8",
                        200, "OK", headers, getAssets().open(path.substring(1)));
                } catch (IOException missing) {
                    return new WebResourceResponse(mime, "UTF-8", 404, "Not found", headers, null);
                }
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (!"https".equals(u.getScheme()) || !server.getRawAuthority().equalsIgnoreCase(u.getEncodedAuthority())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                    return true;
                }
                return false;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (picker != null) picker.onReceiveValue(null);
                picker = callback;
                String[] accept = params != null ? params.getAcceptTypes() : null;
                String mime = "*/*";
                if (accept != null && accept.length == 1 && accept[0] != null && !accept[0].isEmpty()) {
                    mime = accept[0];
                }
                Intent file = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(mime)
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try { startActivityForResult(file, 1); }
                catch (android.content.ActivityNotFoundException e) { picker.onReceiveValue(null); picker = null; }
                return true;
            }
            @Override public boolean onJsConfirm(WebView view, String url, String message, android.webkit.JsResult result) {
                new AlertDialog.Builder(DeskActivity.this).setMessage(message)
                    .setPositiveButton("确定", (d, w) -> result.confirm()).setNegativeButton("取消", (d, w) -> result.cancel())
                    .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
            @Override public boolean onJsAlert(WebView view, String url, String message, android.webkit.JsResult result) {
                new AlertDialog.Builder(DeskActivity.this).setMessage(message)
                    .setPositiveButton("好", (d, w) -> result.confirm()).setOnCancelListener(d -> result.confirm()).show();
                return true;
            }
            @Override public boolean onJsPrompt(WebView view, String url, String message, String value, android.webkit.JsPromptResult result) {
                EditText input = new EditText(DeskActivity.this); input.setText(value); input.setSingleLine(true);
                new AlertDialog.Builder(DeskActivity.this).setTitle(message).setView(input)
                    .setPositiveButton("确定", (d, w) -> result.confirm(input.getText().toString()))
                    .setNegativeButton("取消", (d, w) -> result.cancel()).setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
        });
        setContentView(web);
        web.loadUrl(server.toString() + fragment);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == 1 && picker != null) {
            Uri[] out = null;
            if (result == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    ClipData cd = data.getClipData();
                    int n = Math.min(cd.getItemCount(), 4);
                    out = new Uri[n];
                    for (int i = 0; i < n; i++) out[i] = cd.getItemAt(i).getUri();
                } else if (data.getData() != null && "content".equals(data.getData().getScheme())) {
                    out = new Uri[]{data.getData()};
                }
            }
            picker.onReceiveValue(out);
            picker = null;
        }
    }

    @Override public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript("(function(){return window.__onecodeBack ? window.__onecodeBack() : 'exit'})()", result -> {
            if ("\"handled\"".equals(result)) return;
            new AlertDialog.Builder(this).setItems(new String[]{"退出 OneCode", "重新配对中继"}, (d, i) -> {
                if (i == 0) finish();
                else {
                    if (web != null) { web.destroy(); web = null; }
                    getPreferences(MODE_PRIVATE).edit().remove("relay").apply();
                    pair();
                }
            }).show();
        });
    }
}
