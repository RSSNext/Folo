import { RelativeTime as RelativeTimeBase } from "@follow/components/ui/datetime/index.js"
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipTrigger,
} from "@follow/components/ui/tooltip/index.js"
import { stopPropagation } from "@follow/utils/dom"
import dayjs from "dayjs"
import type { ComponentProps } from "react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import { useGeneralSettingSelector } from "~/atoms/settings/general"
import { useUISettingKey } from "~/atoms/settings/ui"

// Absolute dates follow the Date Format setting unless the caller asks for a format
export const RelativeTime = (props: ComponentProps<typeof RelativeTimeBase>) => {
  const dateFormat = useUISettingKey("dateFormat")
  return <RelativeTimeBase {...props} dateFormatTemplate={props.dateFormatTemplate ?? dateFormat} />
}

// Local calendar days from `date` to `now`. Compared in UTC, where every day has 24 hours, so a
// daylight saving change between the two does not skew the result.
const getCalendarDayDiff = (date: Date, now: Date) =>
  (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())) /
  (1000 * 3600 * 24)

export const RelativeDay = ({
  date,
  plain,
}: {
  date: Date
  /** Text only, without the tooltip button, for use inside another control such as a menu item */
  plain?: boolean
}) => {
  const { t } = useTranslation("common")
  const language = useGeneralSettingSelector((s) => s.language)

  const dateFormatValue = useUISettingKey("dateFormat")
  const formatTemplateString = "lll"
  const dateFormat = dateFormatValue === "default" ? formatTemplateString : dateFormatValue

  const formatDateString = useCallback(
    (date: Date, now: Date) => {
      const diffDays = getCalendarDayDiff(date, now)

      if (diffDays === 0) {
        return t("time.today")
      } else if (diffDays === 1) {
        return t("time.yesterday")
      } else {
        return dayjs(date).format("ll")
      }
    },
    [t],
  )

  const [dateString, setDateString] = useState<string>(() => formatDateString(date, new Date()))

  // Some callers pass a new Date on every render, so depend on the time value
  const timestamp = date.getTime()
  useEffect(() => {
    const date = new Date(timestamp)
    let timer: ReturnType<typeof setTimeout> | undefined

    const update = () => {
      const now = new Date()
      setDateString(formatDateString(date, now))

      // The label only changes at local midnight, and no longer changes once the date is older than
      // yesterday. A timer that fires slightly early just schedules the rest of the wait.
      if (getCalendarDayDiff(date, now) <= 1) {
        const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
        timer = setTimeout(update, nextMidnight.getTime() - now.getTime())
      }
    }
    update()

    return () => clearTimeout(timer)
  }, [timestamp, formatDateString, language])

  const formated = useMemo(() => dayjs(date).format(dateFormat), [dateFormat, date])

  if (plain || formated === dateString) {
    return <>{dateString}</>
  }
  return (
    <Tooltip>
      <TooltipTrigger onFocusCapture={stopPropagation}>{dateString}</TooltipTrigger>
      <TooltipPortal>
        <TooltipContent>{formated}</TooltipContent>
      </TooltipPortal>
    </Tooltip>
  )
}
