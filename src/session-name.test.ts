import { describe, expect, it } from "vitest";
import { composeSessionName, modelAbbreviation } from "./session-name.ts";

describe("composeSessionName", () => {
  it("formats the name as <abbreviation>:<topic>", () => {
    expect(composeSessionName("gpt-6-sol", "分析登录失败问题")).toBe(
      "gpt6s:分析登录失败问题",
    );
  });

  it("trims the model id", () => {
    expect(composeSessionName("  gpt-6-sol  ", "分析登录失败问题")).toBe(
      "gpt6s:分析登录失败问题",
    );
  });

  it("strips the provider segment from the model id", () => {
    expect(composeSessionName("deepseek/deepseek-v4.1-flash", "分析登录失败问题")).toBe(
      "ds-v4f:分析登录失败问题",
    );
    expect(composeSessionName("a/b/c", "登录失败排查")).toBe("c:登录失败排查");
  });

  it("abbreviates known model families to short codes", () => {
    expect(modelAbbreviation("deepseek-v4.1-flash")).toBe("ds-v4f");
    expect(modelAbbreviation("claude-opus-5-6")).toBe("cop5.6");
    expect(modelAbbreviation("claude-sonnet-5-6")).toBe("cson5.6");
    expect(modelAbbreviation("gpt-6.3-astra")).toBe("gpt6.3a");
    expect(modelAbbreviation("muse-ember-1.1")).toBe("me1.1");
  });

  it("falls back to segment initials for unlisted models", () => {
    expect(modelAbbreviation("beam-contributor")).toBe("bc");
    expect(composeSessionName("m", "登录失败排查")).toBe("m:登录失败排查");
  });

  it("fails safely when the provider prefix is all there is", () => {
    expect(composeSessionName("deepseek/", "登录失败排查")).toBeUndefined();
    expect(composeSessionName("/", "登录失败排查")).toBeUndefined();
  });

  it("fails safely without a usable main model id", () => {
    expect(composeSessionName(undefined, "分析登录失败问题")).toBeUndefined();
    expect(composeSessionName("", "分析登录失败问题")).toBeUndefined();
    expect(composeSessionName("   ", "分析登录失败问题")).toBeUndefined();
  });

  it("keeps the topic after the separator untouched", () => {
    expect(composeSessionName("m", "登录失败排查")).toBe("m:登录失败排查");
  });
});
