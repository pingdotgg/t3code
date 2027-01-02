// index.ts imports this just before ./startup. Without a request, a test build is the plain app.
import { request } from "./early";

if (request !== null) require("./recorder");
