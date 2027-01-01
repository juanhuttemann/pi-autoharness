Output "raw.mp4"

Set Shell "bash"
Set FontFamily "JetBrains Mono"
Set FontSize 19
Set LineHeight 1.0
Set Width 1440
Set Height 956
Set Theme "Dracula"
Set Padding 20
Set Framerate 24
Set WaitTimeout 90s

Hide
Type `export PS1='$ '; run() { clear; scriptreplay -t "$DEMO/demo.timing" "$DEMO/demo.tty" >/dev/tty; printf '\033[2J\033[H__DEMO_DONE__\n'; }; clear`
Enter
Wait /\$ ?$/
Type "run"
Enter
Sleep 150ms
Show
Wait+Screen /__DEMO_DONE__/
