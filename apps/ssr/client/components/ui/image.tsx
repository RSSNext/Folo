import { cn } from "@follow/utils/utils"
import * as Avatar from "@radix-ui/react-avatar"
import type { MouseEvent, PropsWithChildren } from "react"
import * as React from "react"
import { Blurhash } from "react-blurhash"

type LazyImageProps = PropsWithChildren<{
  src?: string
  blurhash?: string

  className?: string
  /** Empty for images that only illustrate the entry next to them */
  alt?: string

  height?: number
  width?: number
  onClick?: (e: MouseEvent) => void
}>
export const LazyImage = ({
  ref,
  src,
  blurhash,
  className,
  height,
  width,
  onClick,
  alt = "",
}: LazyImageProps & { ref?: React.Ref<HTMLImageElement | null> }) => {
  return (
    <Avatar.Root className="relative">
      <Avatar.Image
        ref={ref}
        src={src}
        height={height}
        width={width}
        alt={alt}
        className={cn("size-full object-cover", className)}
        onClick={onClick}
        // In the normal tab order, and only when the image does something
        tabIndex={onClick ? 0 : undefined}
      />
      <Avatar.Fallback asChild>
        <div
          className={cn(
            "center size-full max-w-full",

            !blurhash && "bg-theme-inactive/50",
            className,
          )}
          style={{
            aspectRatio: height && width ? width / height : undefined,
            width,
          }}
        >
          {blurhash && (
            <Blurhash hash={blurhash} resolutionX={32} resolutionY={32} className="!size-full" />
          )}
        </div>
      </Avatar.Fallback>
    </Avatar.Root>
  )
}
