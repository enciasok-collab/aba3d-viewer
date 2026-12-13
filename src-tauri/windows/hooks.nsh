; ABA3D Viewer: ganchos del instalador NSIS (Tauri)
; - Al instalar: crea C:\DATA (archivo de exámenes) con permiso de escritura para los usuarios del equipo.
; - Al desinstalar: pregunta si se borran también los exámenes guardados. Solo se borran carpetas
;   creadas por ABA3D (las que tienen aba3d.json); si C:\DATA queda vacía, se elimina.

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ReadEnvStr $0 SystemDrive
  StrCmp $0 "" 0 +2
    StrCpy $0 "C:"
  CreateDirectory "$0\DATA"
  nsExec::Exec 'icacls "$0\DATA" /grant *S-1-5-32-545:(OI)(CI)M /C /Q'
  Pop $0
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  IfSilent aba3d_un_fin
  Push $0
  Push $1
  Push $2
  ReadEnvStr $0 SystemDrive
  StrCmp $0 "" 0 +2
    StrCpy $0 "C:"
  IfFileExists "$0\DATA\*.*" 0 aba3d_un_datos
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "¿Qué desea borrar?$\r$\n$\r$\nSí: el programa y también los exámenes visualizados guardados en $0\DATA (con sus medidas).$\r$\nNo: solo el programa; los exámenes quedan en $0\DATA." IDNO aba3d_un_datos
    FindFirst $1 $2 "$0\DATA\*"
    aba3d_un_loop:
      StrCmp $2 "" aba3d_un_end
      StrCmp $2 "." aba3d_un_next
      StrCmp $2 ".." aba3d_un_next
      IfFileExists "$0\DATA\$2\aba3d.json" 0 aba3d_un_next
        RMDir /r "$0\DATA\$2"
      aba3d_un_next:
      FindNext $1 $2
      Goto aba3d_un_loop
    aba3d_un_end:
    FindClose $1
    RMDir "$0\DATA"
  aba3d_un_datos:
  ; datos internos del programa (caché del visor) del usuario que desinstala
  SetShellVarContext current
  RMDir /r "$LOCALAPPDATA\cl.aba3d.viewer"
  SetShellVarContext all
  Pop $2
  Pop $1
  Pop $0
  aba3d_un_fin:
!macroend
