; Registers PACSman's native messaging host for one Brave extension.
; Silent setup takes the ID as /BRAVEEXTENSION=<id>. Without it, the ID from last time is kept.
!include LogicLib.nsh
!include nsDialogs.nsh

Var BraveExtensionId
Var BraveExtensionField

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

!macro NSIS_HOOK_PREFINISHPAGE
  Page custom BraveExtensionPage BraveExtensionPageLeave

  Function BraveExtensionPage
    ${If} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "Brave extension" "Let your Brave extension open studies in PACSman."
    ReadRegStr $BraveExtensionId HKCU "Software\PACSman\BraveExtension" ""
    nsDialogs::Create 1018
    Pop $0
    ${NSD_CreateLabel} 0 0 100% 36u "If you use the PACSman extension for your RIS, enter its ID. It is the 32 letters shown for the extension on the brave://extensions page, with Developer mode on. Leave this empty if you don't use it."
    Pop $0
    ${NSD_CreateText} 0 44u 100% 13u $BraveExtensionId
    Pop $BraveExtensionField
    ${NSD_SetTextLimit} $BraveExtensionField 64
    GetDlgItem $0 $HWNDPARENT 3
    EnableWindow $0 0
    ${NSD_SetFocus} $BraveExtensionField
    nsDialogs::Show
  FunctionEnd

  Function BraveExtensionPageLeave
    ${NSD_GetText} $BraveExtensionField $BraveExtensionId
    ${If} $BraveExtensionId == ""
      !insertmacro RunNativeHost "unregister --forget"
    ${Else}
      !insertmacro RunNativeHost 'register "$BraveExtensionId"'
    ${EndIf}
    ${If} $0 != 0
      MessageBox MB_ICONEXCLAMATION "$1"
      Abort
    ${EndIf}
  FunctionEnd
!macroend
