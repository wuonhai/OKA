//go:build !windows

package tools

import (
	"os/exec"
	"syscall"
)

func runCommandWithOSIsolation(cmd *exec.Cmd) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	prevCancel := cmd.Cancel
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		if prevCancel != nil {
			return prevCancel()
		}
		if cmd.Process != nil {
			return cmd.Process.Kill()
		}
		return nil
	}
	return cmd.Run()
}
