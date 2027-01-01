//go:build windows

package tools

import (
	"os/exec"
	"unsafe"

	"golang.org/x/sys/windows"
)

// runCommandWithOSIsolation attaches the spawned process tree to a Win32 Job
// Object configured with KILL_ON_JOB_CLOSE, ACTIVE_PROCESS, PROCESS_MEMORY, and
// JOB_MEMORY limits so runaway/fork-bomb child trees are terminated cleanly.
func runCommandWithOSIsolation(cmd *exec.Cmd) error {
	job, jerr := windows.CreateJobObject(nil, nil)
	if jerr != nil {
		return cmd.Run()
	}
	defer windows.CloseHandle(job)

	const (
		maxActiveProcs  = 64
		maxProcessBytes = 512 << 20  // 512 MiB per process
		maxJobBytes     = 1024 << 20 // 1 GiB total job
	)
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags:         windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_ACTIVE_PROCESS | windows.JOB_OBJECT_LIMIT_PROCESS_MEMORY | windows.JOB_OBJECT_LIMIT_JOB_MEMORY,
			ActiveProcessLimit: maxActiveProcs,
		},
		ProcessMemoryLimit: maxProcessBytes,
		JobMemoryLimit:     maxJobBytes,
	}
	_, _ = windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	)

	if err := cmd.Start(); err != nil {
		return err
	}
	if cmd.Process != nil {
		if h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid)); err == nil {
			_ = windows.AssignProcessToJobObject(job, h)
			_ = windows.CloseHandle(h)
		}
	}
	err := cmd.Wait()
	_ = windows.TerminateJobObject(job, 1)
	return err
}
