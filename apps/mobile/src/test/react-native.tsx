import type { ReactNode, Ref } from "react"
import { useImperativeHandle } from "react"
import { vi } from "vitest"

/**
 * As much of React Native as tests need that render screens into a DOM:
 *
 * ```ts
 * // @vitest-environment happy-dom
 * vi.mock("react-native", () => import("@/src/test/react-native"))
 * ```
 */

type StandInProps = {
  children?: ReactNode
  ref?: Ref<unknown>
  testID?: string
  accessibilityLabel?: string
  onPress?: () => void
  disabled?: boolean
}

const measurable = { measure: () => {} }

export const View = ({ children, ref, testID }: StandInProps) => {
  useImperativeHandle(ref, () => measurable, [])
  return <div data-testid={testID}>{children}</div>
}

export const Text = ({ children }: StandInProps) => <span>{children}</span>

export const Pressable = ({
  children,
  testID,
  accessibilityLabel,
  onPress,
  disabled,
}: StandInProps) => (
  <button
    type="button"
    data-testid={testID}
    aria-label={accessibilityLabel}
    onClick={onPress}
    disabled={disabled}
  >
    {children}
  </button>
)

export const Platform = {
  OS: "android" as "android" | "ios",
  Version: 36,
  select: <T,>(options: { android?: T; ios?: T; default?: T }) =>
    options[Platform.OS] ?? options.default,
}

export const StyleSheet = {
  create: <T,>(styles: T) => styles,
  absoluteFill: {},
  hairlineWidth: 1,
}

export const Alert = { alert: vi.fn() }

const backHandlers: Array<() => boolean> = []

export const BackHandler = {
  addEventListener: (_event: "hardwareBackPress", handler: () => boolean) => {
    backHandlers.push(handler)
    return { remove: () => void backHandlers.splice(backHandlers.indexOf(handler), 1) }
  },
}

/** The system's back button. Resolves to whether the app did something about it. */
export const pressHardwareBack = () => backHandlers.toReversed().some((handler) => handler())
