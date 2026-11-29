# OSC 654 markers that bolt's terminal parser (app/utils/shell.ts) expects, mirroring WebContainer's `jsh --osc`.
case $- in *i*) ;; *) return ;; esac

__bolt_first_prompt=1
__bolt_prompt() {
  local code=$?
  if [ -n "$__bolt_first_prompt" ]; then
    __bolt_first_prompt=
    # BoltShell waits for `interactive`, then for a `prompt` before it sends the first command.
    printf '\033]654;interactive\007\033]654;prompt\007'
  else
    printf '\033]654;exit=%s:%s\007\033]654;prompt\007' "$code" "$code"
  fi
}
PROMPT_COMMAND=__bolt_prompt
PS1='\w\n❯ '
