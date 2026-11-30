import * as vscode from "vscode";
import type { StatusCounts } from "@agent-feedback/protocol";
import { StdioRpcClient } from "./rpc-client";

export interface WorkspaceSession {
  readonly folder: vscode.WorkspaceFolder;
  readonly workspaceRoot: string;
  readonly workspaceName: string;
  readonly rpc: StdioRpcClient;
  counts: StatusCounts;
  dispose(): void;
}
