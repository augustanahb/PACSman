; Registers PACSman's native messaging host for the RIS extension in Brave.
; /BRAVEEXTENSION=<id> chooses another extension. Later updates keep that choice.
!include LogicLib.nsh

Var BraveExtensionId

!macro RunNativeHost ARGUMENTS
  nsExec::ExecToStack '"$INSTDIR\pacsman-native-host.exe" ${ARGUMENTS}'
  Pop $0 ; exit code, or "error" if it did not start
  Pop $1 ; its message
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${GetOptions} $CMDLINE "/BRAVEEXTENSION=" $BraveExtensionId
  !insertmacro RunNativeHost "register $BraveExtensionId"
  DetailPrint "$1"
  ${If} $0 != 0
  ${AndIf} $UpdateMode <> 1
    SetErrorLevel 2
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ${If} $DeleteAppDataCheckboxState = 1
      !insertmacro RunNativeHost "unregister --forget"
    ${Else}
      !insertmacro RunNativeHost "unregister"
    ${EndIf}
  ${EndIf}
!macroend
