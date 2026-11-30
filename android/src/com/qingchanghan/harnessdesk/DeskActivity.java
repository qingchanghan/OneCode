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

    private void pair() {
        EditText field = new EditText(this);
        field.setHint("连接令牌或 HTTPS 配对链接");
        field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("连接 OneCode")
            .setMessage("粘贴 Mac 上复制的个人连接令牌。").setView(field)
            .setPositiveButton("连接", null).setNegativeButton("取消",(d,w)->finish()).create();
        dialog.setOnShowListener(d -> dialog.getButton(-1).setOnClickListener(v -> {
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
                field.setText(""); dialog.dismiss(); connect(origin, "#"+fragment);
            } catch (Exception e) { field.setError("配对信息无效"); }
        }));
        dialog.show();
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
