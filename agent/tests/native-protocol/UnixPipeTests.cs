using System.IO.Pipes;
using System.Net.Sockets;
using System.Text;
using Ssam.Agent;
using Xunit;

public sealed class UnixPipeTests
{
    [Fact]
    public async Task MacSocketThatAnsweredTakesTheNextCommandAndASilentOneDoesNot()
    {
        var file = Path.Combine(Path.GetTempPath(), "ssam-" + Guid.NewGuid().ToString("N")[..8]);
        string? identity = "socket-1";
        var client = new UnixStudioPipe(_ => identity);
        using var listener = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        listener.Bind(new UnixDomainSocketEndPoint(file)); listener.Listen(1);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            var first = client.Call([file], ["status"], 500, 2000, deadline.Token);
            using var peer = await listener.AcceptAsync(deadline.Token);
            using var wire = new NetworkStream(peer, false);
            var request = new byte[7]; await wire.ReadExactlyAsync(request, deadline.Token);
            Assert.Equal("status\n", Encoding.UTF8.GetString(request));
            var busy = await Assert.ThrowsAsync<AgentFault>(() => client.Call([file], ["stop"], 50, 2000, deadline.Token));
            Assert.Equal("BRIDGE_BUSY", busy.Code); Assert.False(busy.Sent);
            await wire.WriteAsync("ok\n"u8.ToArray(), deadline.Token);
            Assert.Equal("ok", await first);
            // The bridge keeps one socket file for the whole Studio session: a socket that answered takes the next command.
            var again = client.Call([file], ["status"], 500, 2000, deadline.Token);
            using (var same = await listener.AcceptAsync(deadline.Token))
            using (var sameWire = new NetworkStream(same, false))
            {
                await sameWire.ReadExactlyAsync(request, deadline.Token);
                Assert.Equal("status\n", Encoding.UTF8.GetString(request));
                await sameWire.WriteAsync("again\n"u8.ToArray(), deadline.Token);
                Assert.Equal("again", await again);
            }
            Assert.Equal(0, peer.Available);
            var next = client.Call([file], ["status"], 500, 50, deadline.Token);
            using var second = await listener.AcceptAsync(deadline.Token);
            using var secondWire = new NetworkStream(second, false);
            await secondWire.ReadExactlyAsync(request, deadline.Token);
            var timeout = await Assert.ThrowsAsync<AgentFault>(() => next);
            Assert.Equal("PIPE_REPLY_TIMEOUT", timeout.Code); Assert.True(timeout.Sent); Assert.Null(timeout.Executed);
            // A socket that took a command and gave no answer is not written again until it is a new one.
            var noRepeat = await Assert.ThrowsAsync<AgentFault>(() => client.Call([file], ["status"], 50, 1000, deadline.Token));
            Assert.Equal("BRIDGE_NOT_ATTACHED", noRepeat.Code); Assert.False(noRepeat.Sent);
            Assert.Equal(0, second.Available);
            identity = "socket-2";
            var fresh = client.Call([file], ["status"], 500, 2000, deadline.Token);
            using var third = await listener.AcceptAsync(deadline.Token);
            using var thirdWire = new NetworkStream(third, false);
            await thirdWire.ReadExactlyAsync(request, deadline.Token);
            await thirdWire.WriteAsync("ok\n"u8.ToArray(), deadline.Token);
            Assert.Equal("ok", await fresh);
        }
        finally { listener.Close(); File.Delete(file); }
    }

    // The real thing, on the Mac runner only: the bridge's listener (BridgeServe.cs PipeServer.AcceptOne) creates the next
    // NamedPipeServerStream before the previous one is disposed, and on Unix the instances of one name share one socket
    // file. The agent must send command after command through that same file.
    [Fact]
    public async Task MacBridgeSocketSharedByItsInstancesTakesCommandAfterCommand()
    {
        if (!OperatingSystem.IsMacOS()) return;
        var name = "ssam-test-" + Guid.NewGuid().ToString("N")[..8];
        var file = Path.Combine(Path.GetTempPath(), "CoreFxPipe_" + name);
        var client = new UnixStudioPipe(MacPlatform.SocketIdentity);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        NamedPipeServerStream Instance() => new(name, PipeDirection.InOut, 16, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
        var pipe = Instance();
        async Task Serve(int count)
        {
            for (var i = 0; i < count; i++)
            {
                await pipe.WaitForConnectionAsync(deadline.Token);
                var served = pipe; pipe = Instance();
                using (served)
                {
                    string? line;
                    using (var reader = new StreamReader(served, Encoding.UTF8, leaveOpen: true)) line = await reader.ReadLineAsync(deadline.Token);
                    await served.WriteAsync(Encoding.UTF8.GetBytes(line + "-" + i + "\n"), deadline.Token);
                }
            }
        }
        try
        {
            var server = Serve(3);
            Assert.Equal("status-0", await client.Call([file], ["status"], 5000, 5000, deadline.Token));
            var first = MacPlatform.SocketIdentity(file);
            Assert.NotNull(first);
            Assert.Equal("status-1", await client.Call([file], ["status"], 5000, 5000, deadline.Token));
            Assert.Equal(first, MacPlatform.SocketIdentity(file));
            Assert.Equal("status-2", await client.Call([file], ["status"], 5000, 5000, deadline.Token));
            await server;
        }
        finally { pipe.Dispose(); }
    }

    [Theory]
    [InlineData("/")]
    [InlineData("/Users/test")]
    [InlineData("/Users/test/Library/Agent")]
    [InlineData("/Users/test/Downloads/Agent")]
    [InlineData("/tmp/agent")]
    [InlineData("/Applications/Agent")]
    [InlineData("relative")]
    public void RefusesUnsafeMacDataRoots(string root) => Assert.Throws<ArgumentException>(() => MacPlatform.CheckRoot(root, "/Users/test"));

    [Fact]
    public void AcceptsDedicatedMacDataRoot() => MacPlatform.CheckRoot("/Users/test/SSAM-Agent", "/Users/test");

    [Theory]
    [InlineData("/Users/test/Library/SSAM-Agent/data")]
    [InlineData("/Users/test/Library/SSAM-Agent/data/o11")]
    public void AcceptsManagedMacDataRoot(string root) => MacPlatform.CheckRoot(root, "/Users/test");

    [Theory]
    [InlineData("/Users/test/Library/SSAM-Agent")]
    [InlineData("/Users/test/Library/SSAM-Agent/database")]
    public void RefusesManagedRootSiblings(string root) => Assert.Throws<ArgumentException>(() => MacPlatform.CheckRoot(root, "/Users/test"));
}
