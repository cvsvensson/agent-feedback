import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "./App";

describe("App", () => {
  it("renders studio stub", () => {
    render(<App />);
    expect(screen.getByText("AgentFeedback Studio")).toBeInTheDocument();
  });
});
