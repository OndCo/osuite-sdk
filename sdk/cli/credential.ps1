param([string]$Operation, [string]$Target)
$ErrorActionPreference = 'Stop'
# CRED_TYPE_GENERIC, persisted only on the local machine. The blob is ASCII.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class OSuiteCredential {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Credential {
        public uint flags, type;
        public string target, comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME modified;
        public uint size;
        public IntPtr blob;
        public uint persist, count;
        public IntPtr attributes;
        public string alias, user;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern bool CredWrite(ref Credential value, uint flags);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern bool CredRead(string target, uint type, uint flags, out IntPtr ptr);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern bool CredDelete(string target, uint type, uint flags);
    [DllImport("advapi32.dll")]
    static extern void CredFree(IntPtr ptr);

    public static bool Run(string op, string name) {
        if (op == "delete") return CredDelete(name, 1, 0);
        if (op == "write") {
            string value = Console.In.ReadToEnd();
            var c = new Credential { target=name, type=1, persist=2, user="OSuite",
                size=(uint)value.Length, blob=Marshal.StringToHGlobalAnsi(value) };
            try { return CredWrite(ref c, 0); }
            finally { Marshal.ZeroFreeGlobalAllocAnsi(c.blob); }
        }
        IntPtr ptr;
        if (op != "read" || !CredRead(name, 1, 0, out ptr)) return false;
        try {
            var c = (Credential)Marshal.PtrToStructure(ptr, typeof(Credential));
            Console.Out.Write(Marshal.PtrToStringAnsi(c.blob, (int)c.size));
            return true;
        } finally { CredFree(ptr); }
    }
}
'@
if (-not [OSuiteCredential]::Run($Operation, $Target)) { exit 1 }
