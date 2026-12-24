type ExitHandler = () => Promise<void>;

let exitHandler: ExitHandler | null = null;

/** Lets the global Android back handler ask the mounted workspace to flush & leave. */
export function registerWorkspaceExitHandler(handler: ExitHandler): () => void {
  exitHandler = handler;
  return () => {
    if (exitHandler === handler) exitHandler = null;
  };
}

export function requestWorkspaceExit(): Promise<void> {
  return exitHandler ? exitHandler() : Promise.resolve();
}
