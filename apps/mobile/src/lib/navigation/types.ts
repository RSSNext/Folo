import type { FC } from "react"
import type { ScreenProps, StackPresentationTypes } from "react-native-screens"

export interface NavigationPushOptions<T> {
  Component?: NavigationControllerView<T>
  element?: React.ReactElement
}

export interface NavigationControllerViewExtraProps extends Pick<
  ScreenProps,
  | "sheetAllowedDetents"
  | "sheetCornerRadius"
  | "sheetExpandsWhenScrolledToEdge"
  | "sheetElevation"
  | "sheetGrabberVisible"
  | "sheetInitialDetentIndex"
  | "sheetLargestUndimmedDetentIndex"
  // Transition-related props
  | "stackAnimation"
  | "replaceAnimation"
  | "transitionDuration"
> {
  /**
   * Unique identifier for the view.
   */
  id?: string

  /**
   * Title for the view.
   */
  title?: string

  /**
   * Whether the view is transparent.
   */
  transparent?: boolean
}

export type NavigationControllerView<P = {}> = FC<P> &
  NavigationControllerViewExtraProps & {
    /**
     * The identifier of a view that can open over itself with other props. Without it a view that
     * is on top already is not pushed again, which is meant for quick taps on the same thing.
     */
    getId?: (props: P) => string
  }
export type NavigationControllerViewType = StackPresentationTypes
