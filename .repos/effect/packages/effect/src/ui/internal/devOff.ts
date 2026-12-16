import type * as On from "./devOn.ts"

export const dev: boolean = false

export const checkKeys: typeof On.checkKeys = () => {}

export const checkPaths: typeof On.checkPaths = () => undefined

export const checkPlaced: typeof On.checkPlaced = () => {}

export const checkContent: typeof On.checkContent = () => {}

export const checkShown: typeof On.checkShown = () => {}

export const checkLayers: typeof On.checkLayers = () => {}

export const checkFallback: typeof On.checkFallback = () => {}

export const checkDeclarer: typeof On.checkDeclarer = () => {}

export const lostIn: typeof On.lostIn = () => 0

export const noteCleared: typeof On.noteCleared = () => {}

export const noteClosing: typeof On.noteClosing = () => {}

export const noteMounted: typeof On.noteMounted = () => {}

export const checkRemounts: typeof On.checkRemounts = () => {}
