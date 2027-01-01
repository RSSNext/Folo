import { Button } from "@follow/components/ui/button/index.js"
import { Checkbox } from "@follow/components/ui/checkbox/index.jsx"
import { Input, TextArea } from "@follow/components/ui/input/index.js"
import { Label } from "@follow/components/ui/label/index.jsx"
import { SegmentGroup, SegmentItem } from "@follow/components/ui/segment/index.jsx"
import { Switch } from "@follow/components/ui/switch/index.jsx"
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipTrigger,
} from "@follow/components/ui/tooltip/index.js"
import { cn } from "@follow/utils/utils"
import type { ChangeEventHandler, FocusEventHandler, KeyboardEventHandler, ReactNode } from "react"
import { useCallback, useId, useState } from "react"
import { useTranslation } from "react-i18next"

import { useIsPaymentEnabled } from "~/atoms/server-configs"
import { useTitleCaseIfEnglish } from "~/hooks/common/useTitleCaseIfEnglish"
import { setPendingPlanSelection } from "~/modules/plan-upgrade/plan-selection"

import { SettingPaidLevels } from "./helper/setting-builder"
import { useSetSettingTab } from "./modal/context"

export const PaidBadge: Component<{
  paidLevel: SettingPaidLevels
}> = ({ paidLevel }) => {
  const { t } = useTranslation("settings")
  const setTab = useSetSettingTab()
  const isPaymentEnabled = useIsPaymentEnabled()

  const handleClick = useCallback(
    (e) => {
      e.preventDefault()
      setPendingPlanSelection({ source: "setting_badge" })
      setTab("plan")
    },
    [setTab],
  )

  if (!isPaymentEnabled) {
    return null
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <i className="i-mgc-power block text-accent" onClick={handleClick} />
      </TooltipTrigger>
      <TooltipPortal>
        <TooltipContent>
          {paidLevel === SettingPaidLevels.FreeLimited && (
            <span>{t("control.paid_badge.free_limited")}</span>
          )}
          {paidLevel === SettingPaidLevels.Basic && (
            <span>{t("control.paid_badge.basic_or_higher")}</span>
          )}
        </TooltipContent>
      </TooltipPortal>
    </Tooltip>
  )
}

export const SettingCheckbox: Component<{
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}> = ({ checked, label, onCheckedChange }) => {
  const id = useId()
  const titleCaseIfEnglish = useTitleCaseIfEnglish()
  return (
    <div className="mb-2 flex items-center gap-4">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        className="cursor-auto"
      />
      <Label htmlFor={id}>{titleCaseIfEnglish(label)}</Label>
    </div>
  )
}

export const SettingSwitch: Component<{
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  paidLevel?: SettingPaidLevels
}> = ({ checked, label, onCheckedChange, className, disabled, paidLevel }) => {
  const id = useId()
  const titleCaseIfEnglish = useTitleCaseIfEnglish()
  const handleCheckedChange = (checked: boolean) => {
    onCheckedChange(checked)
  }
  return (
    <div className={cn("mb-3 flex items-center justify-between gap-4", className)}>
      <Label htmlFor={id} className="flex items-center gap-1">
        <span>{titleCaseIfEnglish(label)}</span>
        {!!paidLevel && <PaidBadge paidLevel={paidLevel} />}
      </Label>
      <Switch id={id} checked={checked} onCheckedChange={handleCheckedChange} disabled={disabled} />
    </div>
  )
}

export const SettingInput: Component<{
  label: string
  value: string
  onChange: ChangeEventHandler<HTMLInputElement>
  onBlur?: FocusEventHandler<HTMLInputElement>
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>
  type: string
  vertical?: boolean
  labelClassName?: string
}> = ({ value, label, onChange, onBlur, onKeyDown, labelClassName, className, type, vertical }) => {
  const id = useId()
  const titleCaseIfEnglish = useTitleCaseIfEnglish()

  return (
    <div
      className={cn(
        "mb-1 flex",
        vertical ? "mb-2 flex-col gap-3" : "flex-row items-center justify-between gap-12",
        className,
      )}
    >
      <Label
        className={cn("shrink-0 text-sm font-medium leading-none", labelClassName)}
        htmlFor={id}
      >
        {titleCaseIfEnglish(label)}
      </Label>
      <Input
        type={type}
        id={id}
        value={value}
        onChange={onChange}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
        className="text-xs"
      />
    </div>
  )
}

export const SettingTextArea: Component<{
  label: string
  value: string
  onChange: ChangeEventHandler<HTMLTextAreaElement>
  vertical?: boolean
  labelClassName?: string
}> = ({ value, label, onChange, labelClassName, className, vertical }) => {
  const id = useId()
  const titleCaseIfEnglish = useTitleCaseIfEnglish()

  return (
    <div
      className={cn(
        "mb-1 flex",
        vertical ? "mb-2 flex-col gap-3" : "flex-row items-center justify-between gap-12",
        className,
      )}
    >
      <Label
        className={cn("shrink-0 text-sm font-medium leading-none", labelClassName)}
        htmlFor={id}
      >
        {titleCaseIfEnglish(label)}
      </Label>
      <TextArea id={id} value={value} onChange={onChange} className="text-xs" />
    </div>
  )
}

export const SettingTabbedSegment: Component<{
  label: ReactNode
  value: string
  onValueChanged?: (value: string) => void
  values: { value: string; label: string; icon?: ReactNode }[]
  description?: string
}> = ({ label, className, value, values, onValueChanged, description }) => {
  const [currentValue, setCurrentValue] = useState(value)
  const titleCaseIfEnglish = useTitleCaseIfEnglish()

  return (
    <>
      <div className={cn("mb-3 flex items-center justify-between gap-4", className)}>
        <label className="text-sm font-medium leading-none">
          {typeof label === "string" ? titleCaseIfEnglish(label) : label}
        </label>

        <SegmentGroup
          className="h-8"
          value={currentValue}
          onValueChanged={(v) => {
            setCurrentValue(v)
            onValueChanged?.(v)
          }}
        >
          {values.map((v) => (
            <SegmentItem
              key={v.value}
              value={v.value}
              label={
                <div className="flex items-center gap-1">
                  {v.icon}
                  <span>{v.label}</span>
                </div>
              }
            />
          ))}
        </SegmentGroup>
      </div>
      {description && <SettingDescription className="-mt-3">{description}</SettingDescription>}
    </>
  )
}

export const SettingDescription: Component = ({ children, className }) => (
  <small className={cn("block w-4/5 text-body leading-snug text-text-secondary", className)}>
    {children}
  </small>
)

export const SettingActionItem = ({
  label,
  action,
  buttonText,
}: {
  label: ReactNode
  action: () => void
  buttonText: string
}) => {
  const titleCaseIfEnglish = useTitleCaseIfEnglish()

  return (
    <div className={cn("relative mb-2 mt-4 flex items-center justify-between gap-4")}>
      <div className="text-sm font-medium">
        {typeof label === "string" ? titleCaseIfEnglish(label) : label}
      </div>
      <Button variant="outline" size="sm" onClick={action}>
        {buttonText}
      </Button>
    </div>
  )
}
