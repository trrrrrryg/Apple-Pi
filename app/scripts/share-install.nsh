!macro customInstall
  SetOutPath "$INSTDIR\resources\tools\git"
  CreateDirectory "$OUTDIR\dev\shm"
  CreateDirectory "$OUTDIR\dev\mqueue"
  CreateDirectory "$OUTDIR\tmp"
  DetailPrint "Preparing portable Git and Bash..."
  ; Run the x64 PortableGit post-install scripts against the destination filesystem.
  nsExec::ExecToLog '"$OUTDIR\bin\bash.exe" --noprofile --norc -p -c "export SYSCONFDIR=/etc LC_COLLATE=C; for p in /etc/post-install/*.post; do test -f $$p && . $$p; done"'
  Pop $0
  IfFileExists "$OUTDIR\etc\post-install\99-post-install-cleanup.post" 0 +2
    DetailPrint "Portable Git setup incomplete ($0)"
  SetOutPath "$INSTDIR"
!macroend
