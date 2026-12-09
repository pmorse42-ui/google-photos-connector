import { Hono } from "hono";
import { createApp } from "./http.js";

const app: Hono = createApp({ env: process.env });

export default app;
