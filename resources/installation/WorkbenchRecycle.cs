using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class WorkbenchRecycle
{
    private const uint Silent = 0x0004;
    private const uint NoConfirmation = 0x0010;
    private const uint NoErrorUI = 0x0400;
    private const uint NoConnectedElements = 0x2000;
    private const uint RecycleOnDelete = 0x00080000;
    private const uint EarlyFailure = 0x00100000;
    private const uint AddUndoRecord = 0x20000000;
    private static readonly Guid FileOperationClass = new Guid("3AD05575-8857-4850-9277-11B85BDB8E09");
    private static readonly Guid ShellItemInterface = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");

    [STAThread]
    private static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length != 1 || !Path.IsPathRooted(args[0]))
            return 2;
        try
        {
            Recycle(args[0]);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }

    private static void Recycle(string path)
    {
        var operation = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(FileOperationClass, true));
        try
        {
            operation.SetOperationFlags(Silent | NoConfirmation | NoErrorUI | NoConnectedElements |
                RecycleOnDelete | EarlyFailure | AddUndoRecord);
            var iid = ShellItemInterface;
            IShellItem item;
            Marshal.ThrowExceptionForHR(SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item));
            try
            {
                var progress = new RecycleProgress();
                operation.DeleteItem(item, progress);
                operation.PerformOperations();
                bool aborted;
                operation.GetAnyOperationsAborted(out aborted);
                progress.ThrowIfFailed(aborted);
            }
            finally
            {
                Marshal.ReleaseComObject(item);
            }
        }
        finally
        {
            Marshal.ReleaseComObject(operation);
        }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHCreateItemFromParsingName(
        string path, IntPtr bindingContext, ref Guid iid, out IShellItem item);
}

[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IShellItem { }

[ComImport, Guid("947AAB5F-0A5C-4C13-B4D6-4BF7836FC9F8")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IFileOperation
{
    // The unused entries preserve the order of the native IFileOperation vtable.
    void Advise(IntPtr sink, out uint cookie);
    void Unadvise(uint cookie);
    void SetOperationFlags(uint flags);
    void SetProgressMessage(IntPtr message);
    void SetProgressDialog(IntPtr dialog);
    void SetProperties(IntPtr properties);
    void SetOwnerWindow(IntPtr window);
    void ApplyPropertiesToItem(IntPtr item);
    void ApplyPropertiesToItems(IntPtr items);
    void RenameItem(IntPtr item, IntPtr name, IntPtr sink);
    void RenameItems(IntPtr items, IntPtr name);
    void MoveItem(IntPtr item, IntPtr destination, IntPtr name, IntPtr sink);
    void MoveItems(IntPtr items, IntPtr destination);
    void CopyItem(IntPtr item, IntPtr destination, IntPtr name, IntPtr sink);
    void CopyItems(IntPtr items, IntPtr destination);
    void DeleteItem(IShellItem item, IFileOperationProgressSink sink);
    void DeleteItems(IntPtr items);
    void NewItem(IntPtr destination, uint attributes, IntPtr name, IntPtr template, IntPtr sink);
    void PerformOperations();
    void GetAnyOperationsAborted([MarshalAs(UnmanagedType.Bool)] out bool aborted);
}

[ComImport, Guid("04B0F1A7-9490-44BC-96E1-4296A31252E2")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFileOperationProgressSink
{
    [PreserveSig] int StartOperations();
    [PreserveSig] int FinishOperations(int status);
    [PreserveSig] int PreRenameItem(uint flags, IntPtr item, IntPtr name);
    [PreserveSig] int PostRenameItem(uint flags, IntPtr item, IntPtr name, int status, IntPtr result);
    [PreserveSig] int PreMoveItem(uint flags, IntPtr item, IntPtr destination, IntPtr name);
    [PreserveSig] int PostMoveItem(uint flags, IntPtr item, IntPtr destination, IntPtr name, int status, IntPtr result);
    [PreserveSig] int PreCopyItem(uint flags, IntPtr item, IntPtr destination, IntPtr name);
    [PreserveSig] int PostCopyItem(uint flags, IntPtr item, IntPtr destination, IntPtr name, int status, IntPtr result);
    [PreserveSig] int PreDeleteItem(uint flags, IntPtr item);
    [PreserveSig] int PostDeleteItem(uint flags, IntPtr item, int status, IntPtr result);
    [PreserveSig] int PreNewItem(uint flags, IntPtr destination, IntPtr name);
    [PreserveSig] int PostNewItem(uint flags, IntPtr destination, IntPtr name, IntPtr template, uint attributes, int status, IntPtr result);
    [PreserveSig] int UpdateProgress(uint total, uint done);
    [PreserveSig] int ResetTimer();
    [PreserveSig] int PauseTimer();
    [PreserveSig] int ResumeTimer();
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class RecycleProgress : IFileOperationProgressSink
{
    private const uint DeleteRecycleIfPossible = 0x80;
    private const int Abort = unchecked((int)0x80004004);
    private int status;
    private bool completed;
    private bool canRecycle = true;

    public int PreDeleteItem(uint flags, IntPtr item)
    {
        // The Shell can otherwise offer permanent deletion when recycling is unavailable.
        canRecycle = (flags & DeleteRecycleIfPossible) != 0;
        return canRecycle ? 0 : Abort;
    }

    public int PostDeleteItem(uint flags, IntPtr item, int result, IntPtr destination)
    {
        status = result;
        completed = result >= 0;
        return 0;
    }

    public void ThrowIfFailed(bool aborted)
    {
        if (!canRecycle) throw new IOException("The item cannot be moved to the Recycle Bin.");
        if (status < 0) Marshal.ThrowExceptionForHR(status);
        if (aborted || !completed) throw new IOException("Windows did not complete the recycle operation.");
    }

    public int StartOperations() { return 0; }
    public int FinishOperations(int result) { return 0; }
    public int PreRenameItem(uint flags, IntPtr item, IntPtr name) { return 0; }
    public int PostRenameItem(uint flags, IntPtr item, IntPtr name, int result, IntPtr destination) { return 0; }
    public int PreMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name) { return 0; }
    public int PostMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int result, IntPtr destination) { return 0; }
    public int PreCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name) { return 0; }
    public int PostCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int result, IntPtr destination) { return 0; }
    public int PreNewItem(uint flags, IntPtr folder, IntPtr name) { return 0; }
    public int PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attributes, int result, IntPtr destination) { return 0; }
    public int UpdateProgress(uint total, uint done) { return 0; }
    public int ResetTimer() { return 0; }
    public int PauseTimer() { return 0; }
    public int ResumeTimer() { return 0; }
}
