#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface ZainSourceTextManager : RCTViewManager
@end

@implementation ZainSourceTextManager

RCT_EXPORT_MODULE(ZainSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface ZainSourceTextRunManager : RCTViewManager
@end

@implementation ZainSourceTextRunManager

RCT_EXPORT_MODULE(ZainSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
