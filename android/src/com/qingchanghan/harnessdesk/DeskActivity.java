package com.qingchanghan.harnessdesk;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.util.Base64;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebResourceResponse;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import java.net.URI;
import java.nio.charset.StandardCharsets;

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

    /** First-run screen: what OneCode is, where the token comes from, and a paste field. */
    private void pair() {
        boolean dark = night();
        // Same tokens as the other clients: deep ink accent, neutrals with a trace of blue.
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
        title.setText("连接你的开发机");
        title.setTextSize(24); title.setTextColor(ink); title.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(16), 0, dp(8)); title.setGravity(android.view.Gravity.CENTER);
        column.addView(title);

        android.widget.TextView intro = new android.widget.TextView(this);
        intro.setText("在手机上继续 Mac 和 SSH 开发机里的 Codex、DeepSeek Harness、Claude Code 与 Antigravity 会话。");
        intro.setTextSize(15); intro.setTextColor(muted); intro.setGravity(android.view.Gravity.CENTER);
        intro.setLineSpacing(0, 1.2f);
        column.addView(intro);

        android.widget.TextView steps = new android.widget.TextView(this);
        steps.setText("1  在 Mac 上打开 OneCode，点侧栏底部的手机图标\n2  点「复制连接令牌」，发到这部手机后粘贴到下面");
        steps.setTextSize(14); steps.setTextColor(ink); steps.setLineSpacing(dp(6), 1f);
        steps.setPadding(dp(16), dp(14), dp(16), dp(14));
        android.graphics.drawable.GradientDrawable stepsBg = new android.graphics.drawable.GradientDrawable();
        stepsBg.setColor(card); stepsBg.setCornerRadius(dp(14));
        steps.setBackground(stepsBg);
        android.widget.LinearLayout.LayoutParams stepsLp = new android.widget.LinearLayout.LayoutParams(-1, -2);
        stepsLp.topMargin = dp(24);
        column.addView(steps, stepsLp);

        EditText field = new EditText(this);
        field.setHint("HD1.… 或 https://…");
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
            android.content.ClipboardManager board = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (board != null && board.hasPrimaryClip() && board.getPrimaryClip().getItemCount() > 0) {
                CharSequence text = board.getPrimaryClip().getItemAt(0).coerceToText(this);
                if (text != null) field.setText(text.toString().trim());
            }
        });
        column.addView(paste, new android.widget.LinearLayout.LayoutParams(-2, dp(44)));

        android.widget.Button go = new android.widget.Button(this);
        go.setText("连接"); go.setAllCaps(false); go.setTextColor(dark ? 0xFF0F1424 : 0xFFFFFFFF); go.setTextSize(16);
        android.graphics.drawable.GradientDrawable goBg = new android.graphics.drawable.GradientDrawable();
        goBg.setColor(accent); goBg.setCornerRadius(dp(14));
        go.setBackground(goBg);
        android.widget.LinearLayout.LayoutParams goLp = new android.widget.LinearLayout.LayoutParams(-1, dp(52));
        goLp.topMargin = dp(8);
        column.addView(go, goLp);

        android.widget.TextView note = new android.widget.TextView(this);
        note.setText("令牌只保存在这台设备上，下次打开会自动连接。");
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
                    fragment = "t="+parts[2]+"&k="+parts[3];
                } else {
                    uri=URI.create(input);
                    fragment=uri.getRawFragment();
                }
                if (!"https".equals(uri.getScheme()) || uri.getHost()==null || uri.getRawUserInfo()!=null ||
                    uri.getRawQuery()!=null || !("".equals(uri.getPath()) || "/".equals(uri.getPath())) ||
                    fragment==null || !fragment.matches("(t=[A-Za-z0-9_-]{43}&k=[A-Za-z0-9_-]{43}|k=[A-Za-z0-9_-]{43}&t=[A-Za-z0-9_-]{43})"))
                    throw new IllegalArgumentException();
                URI origin = new URI("https",null,uri.getHost(),uri.getPort(),"/",null,null);
                getPreferences(MODE_PRIVATE).edit().putString("relay",origin.toString()).apply();
                field.setText(""); connect(origin, "#"+fragment);
            } catch (Exception e) { field.setError("令牌或配对链接无效，请从 Mac 重新复制"); }
        });
        setContentView(scroll);
    }

    private void connect(URI origin, String fragment) {
        server=origin;
        web=new WebView(this);
        WebSettings settings=web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.addJavascriptInterface(new Object() {
            /** Called by the page's 断开此设备: forget the relay and return to the welcome screen. */
            @android.webkit.JavascriptInterface public void unpair() {
                runOnUiThread(() -> {
                    getPreferences(MODE_PRIVATE).edit().remove("relay").apply();
                    android.webkit.WebStorage.getInstance().deleteAllData();
                    if (web != null) { web.destroy(); web = null; }
                    pair();
                });
            }
        }, "OneCodeNative");
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!"GET".equals(request.getMethod()) || !"https".equals(uri.getScheme()) ||
                    !server.getRawAuthority().equalsIgnoreCase(uri.getEncodedAuthority())) return null;
                String path = uri.getEncodedPath();
                if ("/".equals(path)) path = "/index.html";
                String mime;
                switch (path) {
                    case "/index.html": mime = "text/html"; break;
                    case "/app.js": case "/transport.mjs": case "/conversation.mjs": case "/markdown.mjs":
                        mime = "text/javascript"; break;
                    case "/style.css": mime = "text/css"; break;
                    case "/onecode-192.png": case "/onecode-512.png": case "/agent-marks.png": mime = "image/png"; break;
                    case "/manifest.webmanifest": mime = "application/manifest+json"; break;
                    default: return null;
                }
                Map<String,String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-store");
                headers.put("X-Content-Type-Options", "nosniff");
                headers.put("Referrer-Policy", "no-referrer");
                headers.put("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
                try {
                    return new WebResourceResponse(mime, mime.startsWith("image/") ? null : "UTF-8",
                        200, "OK", headers, getAssets().open(path.substring(1)));
                } catch (IOException missing) {
                    return new WebResourceResponse(mime, "UTF-8", 404, "Not found", headers, null);
                }
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u=request.getUrl();
                return !"https".equals(u.getScheme()) || !server.getRawAuthority().equalsIgnoreCase(u.getEncodedAuthority());
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (picker!=null) picker.onReceiveValue(null);
                picker=callback;
                Intent file=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
                try { startActivityForResult(file,1); }
                catch (android.content.ActivityNotFoundException e) { picker.onReceiveValue(null); picker=null; }
                return true;
            }
            // Native-looking dialogs instead of "The page at https://… says:".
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
        setContentView(web); web.loadUrl(server.toString()+fragment);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request,result,data);
        if (request==1 && picker!=null) {
            Uri uri=(result==RESULT_OK && data!=null)?data.getData():null;
            picker.onReceiveValue(uri!=null && "content".equals(uri.getScheme())?new Uri[]{uri}:null);
            picker=null;
        }
    }

    @Override public void onBackPressed() {
        if (web==null) {super.onBackPressed();return;}
        web.evaluateJavascript("(function(){var d=document.querySelector('dialog[open]');" +
            "if(d && d.id!=='pair'){d.close();return 'handled'};" +
            "if(d) return 'exit';" +
            "if(document.body.classList.contains('open')){document.getElementById('back').click();return 'handled'};" +
            "var s=document.getElementById('search');" +
            "if(s && s.value){s.value='';s.dispatchEvent(new Event('input'));return 'handled'};" +
            "if(document.querySelector('[data-view=groups][aria-pressed=true]')){document.querySelector('[data-view=recent]').click();return 'handled'};" +
            "return 'exit'})()", result -> {
            if ("\"handled\"".equals(result)) return;
            new AlertDialog.Builder(this).setItems(new String[]{"退出","连接其他中转"},(d,i)->{
                if (i==0) finish();
                else {web.destroy();web=null;getPreferences(MODE_PRIVATE).edit().remove("relay").apply();pair();}
            }).show();
        });
    }
}
