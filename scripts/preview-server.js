// Development preview shares the same internal protocol as the desktop build.
require('node:child_process').execFileSync(require('electron'),[require('node:path').resolve(__dirname,'..')],{
  windowsHide:true,stdio:'inherit'
});
