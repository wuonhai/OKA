import React from "react";

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  resetKey?: string;
  onClose?: () => void;
  fallbackTitle?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error ?? "渲染异常"),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("[oka-ui] ErrorBoundary caught:", error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: "" });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          data-testid="error-boundary"
          role="alert"
          className="flex h-full min-h-[160px] w-full flex-1 flex-col items-center justify-center gap-3 rounded-2xl bg-card p-6 text-center"
        >
          <p className="text-sm font-semibold text-foreground">
            {this.props.fallbackTitle || "界面渲染遇到问题"}
          </p>
          <p className="max-w-md text-xs text-muted-foreground">{this.state.message}</p>
          <div className="flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: "" })}
              className="cursor-pointer rounded-full bg-foreground px-4 py-1.5 text-xs font-medium text-background hover:opacity-90"
            >
              重试渲染
            </button>
            {this.props.onClose ? (
              <button
                type="button"
                data-testid="error-boundary-close"
                onClick={() => {
                  this.setState({ hasError: false, message: "" });
                  this.props.onClose?.();
                }}
                className="cursor-pointer rounded-full bg-muted px-4 py-1.5 text-xs font-medium text-foreground hover:opacity-85"
              >
                关闭窗口
              </button>
            ) : (
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="cursor-pointer rounded-full bg-muted px-4 py-1.5 text-xs font-medium text-foreground hover:opacity-85"
              >
                刷新页面
              </button>
            )}
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
