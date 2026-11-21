import type { ColorValue } from "react-native";
import Svg, { Text as SvgText } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedText = withUniwind(SvgText);

/** Product wordmark — must spell Zain, never donor letterforms. */
export function ZainWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const width = props.height * (56 / 20);
  return (
    <Svg accessibilityLabel="Zain" height={props.height} width={width} viewBox="0 0 56 20">
      <ThemedText
        x="0"
        y="15.5"
        fill="currentColor"
        color={props.color}
        colorClassName={props.colorClassName}
        fontSize="16"
        fontWeight="650"
        letterSpacing="-0.03em"
      >
        Zain
      </ThemedText>
    </Svg>
  );
}

/** @deprecated Use ZainWordmark */
export const T3Wordmark = ZainWordmark;
