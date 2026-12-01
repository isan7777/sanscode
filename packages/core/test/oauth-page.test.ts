import { describe, expect, test } from "bun:test"
import { OauthCallbackPage } from "../src/oauth/page"

describe("OauthCallbackPage", () => {
  test("escapes bootstrap options embedded in the inline script", () => {
    const html = OauthCallbackPage.bootstrap({
      provider: `xAI</script><script>alert("provider")</script>`,
      tokenPath: `/token</script><script>alert("path")</script>`,
    })

    expect(html.match(/<\/script>/g)).toHaveLength(1)
    expect(html).toContain(`xAI\\u003c/script>\\u003cscript>alert(\\\"provider\\\")\\u003c/script>`)
    expect(html).toContain(`/token\\u003c/script>\\u003cscript>alert(\\\"path\\\")\\u003c/script>`)
  })

  test("only accepts validated loopback Control Center return URLs on callback pages", () => {
    try {
      OauthCallbackPage.setControlCenterReturnUrl("https://evil.attacker/phish")
      expect(OauthCallbackPage.getControlCenterReturnUrl()).toBeUndefined()

      OauthCallbackPage.setControlCenterReturnUrl("http://127.0.0.1/no-port")
      expect(OauthCallbackPage.getControlCenterReturnUrl()).toBeUndefined()

      OauthCallbackPage.setControlCenterReturnUrl("http://127.0.0.1:9999")
      expect(OauthCallbackPage.getControlCenterReturnUrl()).toBe("http://127.0.0.1:9999/")

      const okHtml = OauthCallbackPage.success({ provider: "OpenCode" })
      expect(okHtml).toContain("Return to SansCode Control Center")
      expect(okHtml).toContain("oauth=complete")
      expect(okHtml).toContain("provider=OpenCode")
      expect(okHtml).toContain("window.location.replace")

      const errHtml = OauthCallbackPage.error("Access denied", { provider: "OpenCode" })
      expect(errHtml).toContain("Return to SansCode Control Center")
      expect(errHtml).toContain("oauth=error")
      expect(errHtml).not.toContain("window.location.replace")
    } finally {
      OauthCallbackPage.setControlCenterReturnUrl(undefined)
    }
  })
})
