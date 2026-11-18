package store

import (
	"errors"

	"golang.org/x/sys/windows"
)

func (s *Store) syncDir() error {
	path, err := windows.UTF16PtrFromString(s.dir)
	if err != nil {
		return err
	}
	// FlushFileBuffers requires write access, including for directory handles.
	h, err := windows.CreateFile(path, windows.GENERIC_WRITE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return err
	}
	return errors.Join(windows.FlushFileBuffers(h), windows.CloseHandle(h))
}
