import { forwardRef, type ComponentRef } from 'react';
import { Pressable as Base, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';

type Props = PressableProps & { feedback?: boolean };

/** Every tappable control dims the same way the save button does. */
export const Pressable = forwardRef<ComponentRef<typeof Base>, Props>(function Pressable(
  { style, disabled, feedback = true, ...props },
  ref,
) {
  return (
    <Base
      {...props}
      ref={ref}
      disabled={disabled}
      style={(state) => {
        const base = typeof style === 'function' ? style(state) : style;
        if (!feedback || disabled || !state.pressed) return base as StyleProp<ViewStyle>;
        return [base as StyleProp<ViewStyle>, { opacity: 0.55 }];
      }}
    />
  );
});
