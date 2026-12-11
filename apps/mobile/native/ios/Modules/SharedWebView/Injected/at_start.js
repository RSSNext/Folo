//
//  at_start.js
//  Pods
//
//  Created by Innei on 2025/2/6.
//
;(() => {
  window.__RN__ = true

  function send(data) {
    window.webkit.messageHandlers.message.postMessage?.(JSON.stringify(data))
  }

  window.bridge = {
    measure: () => {
      send({
        type: "measure",
      })
    },
    setContentHeight: (height) => {
      send({
        type: "setContentHeight",
        payload: height,
      })
    },
    previewImage: (data) => {
      send({
        type: "previewImage",
        payload: {
          imageUrls: data.imageUrls,
          index: data.index || 0,
        },
      })
    },
    seekAudio: (time) => {
      send({
        type: "audio:seekTo",
        payload: {
          time,
        },
      })
    },
  }

  // Signal readiness once DOM is interactive/loaded (guard to send once)
  if (!window.__FO_WEBVIEW_READY__) {
    let sent = false
    const sendReady = () => {
      if (sent) return
      sent = true
      window.__FO_WEBVIEW_READY__ = true
      try {
        send({ type: "ready" })
      } catch {
        /* empty */
      }
    }
    document.addEventListener("DOMContentLoaded", sendReady)
    window.addEventListener("load", sendReady)
  }

  // The entry HTML is loaded from a file:// URL, so its image requests carry no `Referer`, which
  // hotlink-protected CDNs (e.g. img*.doubanio.com) reject, and its `crossorigin` images fail on
  // hosts that send no `Access-Control-Allow-Origin`. React sets `src` with `setAttribute`, which
  // skips the `Image.prototype.src` rewrite in FOWebView.swift, so retry a failed content image once
  // through the follow-image: scheme: FollowImageURLSchemeHandler fetches it with its own origin as
  // `Referer` and allows any origin. A failed follow-image: request is never retried, so this
  // cannot loop.
  window.addEventListener(
    "error",
    (event) => {
      const image = event.target
      if (!image || image.tagName !== "IMG") return

      const src = (image.getAttribute("src") || "").trim()
      const prefix = /^(?:https?:)?\/\//i.exec(src)
      if (!prefix) return

      image.setAttribute("src", `follow-image://${src.slice(prefix[0].length)}`)
    },
    // Resource load errors do not bubble, so they can only be observed in the capture phase
    true,
  )
})()
