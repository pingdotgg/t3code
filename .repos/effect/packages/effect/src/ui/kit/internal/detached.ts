import * as Predicate from "../../../Predicate.ts"
import * as HtmlSubscription from "../../html/HtmlSubscription.ts"
import type * as Subscription from "../../Subscription.ts"

export interface DetachedChannel<M> {
  readonly send: (document: Document, popupId: string, message: M) => void
  readonly subscription: (popupId: string) => Subscription.Subscription<M>
}

export const detachedChannel = <M>(name: string): DetachedChannel<M> => {
  const tag = Symbol(name)
  const typeOf = (popupId: string) => `effect-ui-kit:${name}:${popupId}`
  return {
    send: (document, popupId, message) => {
      document.dispatchEvent(
        new CustomEvent(typeOf(popupId), { detail: { [tag]: message } })
      )
    },
    subscription: (popupId) =>
      HtmlSubscription.onCustomEvent(
        typeOf(popupId),
        ({ detail }) => Predicate.hasProperty(detail, tag) ? detail[tag] as M : undefined
      )
  }
}
