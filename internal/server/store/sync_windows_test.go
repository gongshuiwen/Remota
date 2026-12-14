package store

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestGuardDirectorySyncFailure(t *testing.T) {
	dir, _, _ := initial(t)
	s, _, err := Open(dir)
	must(t, err)
	t.Cleanup(func() { must(t, s.Close()) })
	path, err := windows.UTF16PtrFromString(dir)
	must(t, err)
	// Deny a writable directory handle while still allowing the marker file write.
	h, err := windows.CreateFile(path, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	must(t, err)
	t.Cleanup(func() { must(t, windows.CloseHandle(h)) })
	if err = s.WriteGuard(Guard{Action: "recovery", ResetAdmin: true}); !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		t.Fatalf("directory sync failure was hidden: %v", err)
	}
	_, pending, err := s.Pending()
	must(t, err)
	if !pending {
		t.Fatal("failed sync removed the recovery marker")
	}
}
