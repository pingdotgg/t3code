import { Effect, Layer } from "effect"
import { BrowserHost } from "effect/ui/html"
import { SnakeGame } from "./SnakeGame.ts"

const Main = BrowserHost.mount(SnakeGame, {}, document.getElementById("root")!)

Layer.launch(Main).pipe(Effect.runFork)
