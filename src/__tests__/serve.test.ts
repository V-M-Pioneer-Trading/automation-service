/** @file The server the process listens with (meta#533): no header is dropped, whatever their number. */
import express from "express";
import http from "http";
import type { AddressInfo } from "net";
import { serve } from "../server";

describe("serve", () => {
  it("reads a header that comes after two thousand others", async () => {
    const app = express().get("/", (req, res) => { res.send(req.headers["x-forwarded-for"] ?? "dropped"); });
    const server = serve(app, 0);
    await new Promise((resolve) => server.once("listening", resolve));
    // Node's own limit is 2000 headers; names this short stay under its cap on their size.
    const headers = [...Array.from({ length: 2100 }, () => ["a", ""]).flat(), "X-Forwarded-For", "203.0.113.9"];
    const body = await new Promise<string>((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      http
        .get({ port, path: "/", headers: ["Host", "localhost", ...headers] }, (res) => {
          let text = "";
          res.on("data", (chunk: Buffer) => (text += chunk.toString()));
          res.on("end", () => { resolve(text); });
        })
        .on("error", reject);
    });
    server.closeAllConnections();
    server.close();
    expect(body).toBe("203.0.113.9");
  });
});
