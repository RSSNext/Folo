import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  apply: vi.fn(),
  fetchSessionUser: vi.fn(),
  handleSessionChanges: vi.fn(),
  whoami: vi.fn(),
}))

vi.mock("@follow/store/user/getters", () => ({ whoami: mocks.whoami }))
vi.mock("@follow/store/user/hooks", () => ({ fetchSessionUser: mocks.fetchSessionUser }))
vi.mock("~/lib/auth", () => ({ oneTimeToken: { apply: mocks.apply } }))
vi.mock("~/queries/auth", () => ({ handleSessionChanges: mocks.handleSessionChanges }))

const { applySignInLink } = await import("./apply-sign-in-link")

describe("applySignInLink", () => {
  const confirmSwitch = vi.fn<() => Promise<boolean>>()

  const expectSignedInByLink = () => {
    expect(mocks.apply).toHaveBeenCalledExactlyOnceWith({ token: "link-token" })
    expect(mocks.handleSessionChanges).toHaveBeenCalledTimes(1)
  }
  const expectNothingChanged = () => {
    expect(mocks.apply).not.toHaveBeenCalled()
    expect(mocks.handleSessionChanges).not.toHaveBeenCalled()
  }

  beforeEach(() => {
    vi.resetAllMocks()
  })

  it("signs in at once when nobody is signed in", async () => {
    mocks.fetchSessionUser.mockResolvedValue(null)

    await applySignInLink("link-token", { confirmSwitch })

    expect(confirmSwitch).not.toHaveBeenCalled()
    expectSignedInByLink()
  })

  it("signs in at once after the session has expired", async () => {
    mocks.fetchSessionUser.mockResolvedValue(null)
    mocks.whoami.mockReturnValue({ id: "user-1" })

    await applySignInLink("link-token", { confirmSwitch })

    expect(confirmSwitch).not.toHaveBeenCalled()
    expectSignedInByLink()
  })

  it("keeps the account when somebody who is signed in says no", async () => {
    mocks.fetchSessionUser.mockResolvedValue({ user: { id: "user-1" } })
    confirmSwitch.mockResolvedValue(false)

    await applySignInLink("link-token", { confirmSwitch })

    expect(confirmSwitch).toHaveBeenCalledTimes(1)
    expectNothingChanged()
  })

  it("changes the account when somebody who is signed in says yes", async () => {
    mocks.fetchSessionUser.mockResolvedValue({ user: { id: "user-1" } })
    confirmSwitch.mockResolvedValue(true)

    await applySignInLink("link-token", { confirmSwitch })

    expectSignedInByLink()
  })

  it("asks when the server does not answer and somebody was signed in", async () => {
    mocks.fetchSessionUser.mockRejectedValue(new Error("offline"))
    mocks.whoami.mockReturnValue({ id: "user-1" })
    confirmSwitch.mockResolvedValue(false)

    await applySignInLink("link-token", { confirmSwitch })

    expect(confirmSwitch).toHaveBeenCalledTimes(1)
    expectNothingChanged()
  })
})
