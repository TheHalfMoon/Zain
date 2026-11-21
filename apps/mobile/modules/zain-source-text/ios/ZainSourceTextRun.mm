#import "ZainSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "ZainSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/ZainSourceTextSpec/Props.h>
#import <react/renderer/components/ZainSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface ZainSourceTextRun () <RCTZainSourceTextRunViewProtocol>

@end

@implementation ZainSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      ZainSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const ZainSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<ZainSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<ZainSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> ZainSourceTextRunCls(void) {
  return ZainSourceTextRun.class;
}

@end
