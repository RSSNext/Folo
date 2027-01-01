import { Button } from "@follow/components/ui/button/index.js"
import { Label } from "@follow/components/ui/label/index.js"
import { whoami } from "@follow/store/user/getters"
import { FollowAPIError } from "@follow-app/client-sdk"
import { useMutation } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { useModalStack } from "~/components/ui/modal/stacked/hooks"
import { getFetchErrorInfo } from "~/lib/error-parser"
import { deleteUser } from "~/queries/auth"

import { useTOTPModalWrapper } from "./hooks"

const ConfirmDeletion = () => {
  const { t } = useTranslation("settings")
  const askForCode = useTOTPModalWrapper(deleteUser, { force: true })
  const { mutate: deleteWithoutCode, isPending } = useMutation({
    mutationFn: () => deleteUser(),
    onError: (error) => {
      const reason = getFetchErrorInfo(error).message || t("error_screen.unknown", { ns: "common" })
      if (error instanceof FollowAPIError && error.status < 500) {
        toast.error(t("profile.delete_account.failed"), { description: reason })
        return
      }
      // No answer came back, or only one from in between, such as a 504, or signing out failed
      // afterwards: the account may be gone
      toast.error(reason)
    },
  })

  return (
    <div className="max-w-96">
      <p className="mb-4 text-sm text-zinc-500">
        {t("profile.delete_account.confirm_description")}
      </p>
      <Button
        variant="outline"
        disabled={isPending}
        onClick={() => {
          // The server only asks for a code when two-factor authentication is on
          if (whoami()?.twoFactorEnabled) askForCode({})
          else deleteWithoutCode()
        }}
      >
        {t("words.delete", { ns: "common" })}
      </Button>
    </div>
  )
}

export const DeleteAccount = () => {
  const { t } = useTranslation("settings")
  const { present } = useModalStack()

  return (
    <div className="flex items-center justify-between">
      <Label>{t("profile.delete_account.label")}</Label>
      <Button
        variant="outline"
        onClick={() => {
          present({
            title: t("profile.delete_account.confirm_title"),
            content: ConfirmDeletion,
          })
        }}
      >
        {t("words.delete", { ns: "common" })}
      </Button>
    </div>
  )
}
