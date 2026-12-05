#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <stddef.h>
#include <stdint.h>

// Minimal ABI-stable Node-API (N-API v4+) declarations — zero node-gyp / header dependency.
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_threadsafe_function__* napi_threadsafe_function;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef void (*napi_threadsafe_function_call_js)(napi_env env, napi_value js_cb, void* context, void* data);

extern "C" {
  napi_status napi_get_cb_info(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
  napi_status napi_get_value_string_utf8(napi_env, napi_value, char*, size_t, size_t*);
  napi_status napi_get_value_bool(napi_env, napi_value, bool*);
  napi_status napi_create_string_utf8(napi_env, const char*, size_t, napi_value*);
  napi_status napi_get_boolean(napi_env, bool, napi_value*);
  napi_status napi_create_function(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
  napi_status napi_set_named_property(napi_env, napi_value, const char*, napi_value);
  napi_status napi_call_function(napi_env, napi_value, napi_value, size_t, const napi_value*, napi_value*);
  napi_status napi_get_undefined(napi_env, napi_value*);
  napi_status napi_create_threadsafe_function(napi_env, napi_value, napi_value, napi_value, size_t, size_t, void*, void*, void*, napi_threadsafe_function_call_js, napi_threadsafe_function*);
  napi_status napi_call_threadsafe_function(napi_threadsafe_function, void*, int);
}

static napi_threadsafe_function g_click_tsfn = nullptr;

static NSString* ReadNSString(napi_env env, napi_value val) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != 0) return @"";
  char* buf = (char*)malloc(len + 1);
  if (!buf) return @"";
  napi_get_value_string_utf8(env, val, buf, len + 1, &len);
  NSString* s = [[NSString alloc] initWithBytes:buf length:len encoding:NSUTF8StringEncoding];
  free(buf);
  return s ?: @"";
}

static void CallJSClick(napi_env env, napi_value js_cb, void*, void* data) {
  char* key = (char*)data;
  if (env && js_cb && key) {
    napi_value undef = nullptr, arg = nullptr, ret = nullptr;
    napi_get_undefined(env, &undef);
    napi_create_string_utf8(env, key, (size_t)-1, &arg);
    napi_call_function(env, undef, js_cb, 1, &arg, &ret);
  }
  if (key) free(key);
}

@interface OneCodeUNDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation OneCodeUNDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter*)center
       willPresentNotification:(UNNotification*)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
  completionHandler(UNNotificationPresentationOptionBanner |
                    UNNotificationPresentationOptionSound |
                    UNNotificationPresentationOptionList);
}

- (void)userNotificationCenter:(UNUserNotificationCenter*)center
didReceiveNotificationResponse:(UNNotificationResponse*)response
         withCompletionHandler:(void (^)(void))completionHandler {
  NSString* key = response.notification.request.content.userInfo[@"sessionKey"];
  if (key.length > 0 && g_click_tsfn) {
    char* copy = strdup(key.UTF8String);
    napi_call_threadsafe_function(g_click_tsfn, copy, 0);
  }
  completionHandler();
}
@end

static OneCodeUNDelegate* g_delegate = nil;

static napi_value InitNotifier(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  if (argc >= 1 && argv[0] && !g_click_tsfn) {
    napi_value resName = nullptr;
    napi_create_string_utf8(env, "onecode_notify_click", (size_t)-1, &resName);
    napi_create_threadsafe_function(env, argv[0], nullptr, resName, 0, 1, nullptr, nullptr, nullptr, CallJSClick, &g_click_tsfn);
  }

  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      UNUserNotificationCenter* center = [UNUserNotificationCenter currentNotificationCenter];
      if (!g_delegate) {
        g_delegate = [[OneCodeUNDelegate alloc] init];
      }
      center.delegate = g_delegate;
      UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
      [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError* error) {
        if (error) NSLog(@"[OneCodeNotify] auth error: %@", error);
      }];
    } @catch (NSException* ex) {
      NSLog(@"[OneCodeNotify] init exception: %@", ex);
    }
  });

  napi_value ok = nullptr;
  napi_get_boolean(env, true, &ok);
  return ok;
}

static napi_value SendNotification(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  NSString* title = argc > 0 ? ReadNSString(env, argv[0]) : @"OneCode";
  NSString* subtitle = argc > 1 ? ReadNSString(env, argv[1]) : @"";
  NSString* body = argc > 2 ? ReadNSString(env, argv[2]) : @"";
  bool silent = false;
  if (argc > 3) napi_get_value_bool(env, argv[3], &silent);
  NSString* sessionKey = argc > 4 ? ReadNSString(env, argv[4]) : @"";

  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      UNUserNotificationCenter* center = [UNUserNotificationCenter currentNotificationCenter];
      if (!g_delegate) {
        g_delegate = [[OneCodeUNDelegate alloc] init];
        center.delegate = g_delegate;
      }
      UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
      [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError* error) {
        if (!granted) {
          if (error) NSLog(@"[OneCodeNotify] not granted: %@", error);
          return;
        }
        UNMutableNotificationContent* content = [[UNMutableNotificationContent alloc] init];
        content.title = title;
        content.subtitle = subtitle;
        content.body = body;
        if (!silent) content.sound = [UNNotificationSound defaultSound];
        if (sessionKey.length > 0) content.userInfo = @{@"sessionKey": sessionKey};
        NSString* ident = [[NSUUID UUID] UUIDString];
        UNNotificationRequest* req = [UNNotificationRequest requestWithIdentifier:ident content:content trigger:nil];
        [center addNotificationRequest:req withCompletionHandler:^(NSError* addErr) {
          if (addErr) NSLog(@"[OneCodeNotify] add error: %@", addErr);
        }];
      }];
    } @catch (NSException* ex) {
      NSLog(@"[OneCodeNotify] send exception: %@", ex);
    }
  });

  napi_value ok = nullptr;
  napi_get_boolean(env, true, &ok);
  return ok;
}

extern "C" __attribute__((visibility("default")))
napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_value fnInit = nullptr, fnSend = nullptr;
  napi_create_function(env, "init", (size_t)-1, InitNotifier, nullptr, &fnInit);
  napi_create_function(env, "send", (size_t)-1, SendNotification, nullptr, &fnSend);
  napi_set_named_property(env, exports, "init", fnInit);
  napi_set_named_property(env, exports, "send", fnSend);
  return exports;
}
