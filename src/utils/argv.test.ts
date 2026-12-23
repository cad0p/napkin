import { describe, expect, test } from "vitest";
import { rewriteLandHelpArgv } from "./argv.js";

describe("rewriteLandHelpArgv", () => {
  test("maps land --help <topic> to --explain <topic>", () => {
    expect(
      rewriteLandHelpArgv(["node", "napkin", "land", "--help", "conflicts"]),
    ).toEqual(["node", "napkin", "land", "--explain", "conflicts"]);
    expect(
      rewriteLandHelpArgv(["node", "napkin", "-q", "land", "-h", "ops"]),
    ).toEqual(["node", "napkin", "-q", "land", "--explain", "ops"]);
  });

  test("keeps the short help and global options intact", () => {
    expect(rewriteLandHelpArgv(["node", "napkin", "land", "--help"])).toEqual([
      "node",
      "napkin",
      "land",
      "--help",
    ]);
    expect(
      rewriteLandHelpArgv([
        "node",
        "napkin",
        "--vault",
        "/a/b",
        "land",
        "--help",
        "retry",
      ]),
    ).toEqual([
      "node",
      "napkin",
      "--vault",
      "/a/b",
      "land",
      "--explain",
      "retry",
    ]);
  });

  test("leaves other commands, flags and topics alone", () => {
    expect(
      rewriteLandHelpArgv(["node", "napkin", "read", "--help", "ops"]),
    ).toEqual(["node", "napkin", "read", "--help", "ops"]);
    expect(
      rewriteLandHelpArgv(["node", "napkin", "land", "--help", "NOT A TOPIC"]),
    ).toEqual(["node", "napkin", "land", "--help", "NOT A TOPIC"]);
    expect(
      rewriteLandHelpArgv(["node", "napkin", "land", "--summary", "land"]),
    ).toEqual(["node", "napkin", "land", "--summary", "land"]);
  });
});
