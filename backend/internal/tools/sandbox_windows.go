//go:build windows

package tools

import (
	"os/exec"
	"unsafe"

	"golang.org/x/sys/windows"
)

// runCommandWithOSIsolation attaches the spawned process tree to a Win32 Job
// Object configured with KILL_ON_JOB_CLOSE and ACTIVE_PROCESS limits so
// runaway/fork-bomb child trees are terminated cleanly without deadlocking
// .NET CLR / PowerShell virtual-memory reservations.
func runCommandWithOSIsolation(cmd *exec.Cmd) error {
	job, jerr := windows.CreateJobObject(nil, nil)
	if jerr != nil {
		return cmd.Run()
	}
	defer windows.CloseHandle(job)

	const maxActiveProcs = 64
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags:         windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
			ActiveProcessLimit: maxActiveProcs,
		},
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
