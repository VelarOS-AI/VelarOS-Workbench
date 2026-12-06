import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;

/** Local JVM bridge. Requests are tab-separated, with base64 arguments; responses are DAP objects. */
class WorkbenchJvmDebugDriver {
    private record Breakpoint(int id, int line, List<BreakpointRequest> requests) {}
    private final int port;
    private final Path root;
    private final Path entry;
    private final PrintWriter out = new PrintWriter(System.out, true, StandardCharsets.UTF_8);
    private final Map<Path, List<Breakpoint>> breakpoints = new LinkedHashMap<>();
    private final Map<Integer, Object> handles = new HashMap<>();
    private final AtomicBoolean closed = new AtomicBoolean();
    private VirtualMachine vm;
    private EventSet stoppedEvents;
    private ThreadReference stoppedThread;
    private ExceptionEvent currentException;
    private ExceptionRequest exceptionRequest;
    private StepRequest stepping;
    private int nextId = 1;

    WorkbenchJvmDebugDriver(int port, Path root, Path entry) {
        this.port = port;
        this.root = root;
        this.entry = entry;
    }

    public static void main(String[] args) throws Exception {
        var driver = new WorkbenchJvmDebugDriver(
            Integer.parseInt(args[0]), Paths.get(args[1]), args[2].isEmpty() ? null : Paths.get(args[2]));
        try (var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            for (String line; !driver.closed.get() && (line = input.readLine()) != null;) {
                driver.readRequest(line);
            }
        } finally {
            driver.disconnect();
        }
    }

    private synchronized void readRequest(String line) {
        String[] fields = line.split("\\t", -1);
        int request = Integer.parseInt(fields[0]);
        String command = fields[1];
        String[] args = Arrays.stream(fields, 2, fields.length)
            .map(field -> new String(Base64.getDecoder().decode(field), StandardCharsets.UTF_8))
            .toArray(String[]::new);
        try {
            Object body = invoke(command, args);
            write(Map.of("type", "response", "request_seq", request, "success", true, "body", body));
            if (command.equals("attach")) event("initialized", Map.of());
        } catch (Exception error) {
            String message = Objects.toString(error.getMessage(), error.getClass().getSimpleName());
            write(Map.of("type", "response", "request_seq", request, "success", false, "message", message));
        }
    }

    private Object invoke(String command, String[] args) throws Exception {
        switch (command) {
            case "initialize":
                return Map.of("exceptionBreakpointFilters", List.of(Map.of("filter", "uncaught")));
            case "attach":
                attach();
                return Map.of();
            case "configurationDone":
                vm.resume();
                return Map.of();
            case "setBreakpoints":
                return Map.of("breakpoints", setBreakpoints(Paths.get(args[0]), Arrays.copyOfRange(args, 1, args.length)));
            case "setExceptionBreakpoints":
                setExceptionPause(args.length > 0);
                return Map.of();
            case "continue", "next", "stepIn", "stepOut":
                resume(command);
                return Map.of("allThreadsContinued", true);
            case "pause":
                pause();
                return Map.of();
            case "threads":
                return Map.of("threads", vm.allThreads().stream().map(thread ->
                    Map.of("id", thread.uniqueID(), "name", thread.name())).toList());
            case "stackTrace":
                return Map.of("stackFrames", stackTrace());
            case "scopes":
                return Map.of("scopes", List.of(Map.of(
                    "name", "Locals", "variablesReference", Integer.parseInt(args[0]), "expensive", false)));
            case "variables":
                return Map.of("variables", variables(handles.get(Integer.parseInt(args[0]))));
            case "evaluate":
                return evaluate(args[0], Integer.parseInt(args[1]));
            case "exceptionInfo":
                if (currentException != null) return Map.of(
                    "exceptionId", currentException.exception().referenceType().name(),
                    "description", currentException.exception().referenceType().name());
                return Map.of("exceptionId", "JVM exception");
            case "disconnect":
                disconnect();
                return Map.of();
            default:
                throw new UnsupportedOperationException(command);
        }
    }

    private void attach() throws Exception {
        var connector = Bootstrap.virtualMachineManager().attachingConnectors().stream()
            .filter(candidate -> candidate.name().equals("com.sun.jdi.SocketAttach"))
            .findFirst().orElseThrow();
        var arguments = connector.defaultArguments();
        arguments.get("hostname").setValue("127.0.0.1");
        arguments.get("port").setValue(Integer.toString(port));
        arguments.get("timeout").setValue("750");
        long deadline = System.nanoTime() + (entry == null ? 115_000_000_000L : 7_000_000_000L);
        for (;;) {
            try {
                vm = connector.attach(arguments);
                break;
            } catch (java.net.ConnectException error) {
                if (System.nanoTime() >= deadline) throw error;
                Thread.sleep(80);
            }
        }
        var prepare = vm.eventRequestManager().createClassPrepareRequest();
        for (String platform : List.of("java.*", "javax.*", "jdk.*", "sun.*", "com.sun.*"))
            prepare.addClassExclusionFilter(platform);
        prepare.setSuspendPolicy(EventRequest.SUSPEND_ALL);
        prepare.enable();
        var reader = new Thread(this::readEvents, "workbench-jvm-events");
        reader.setDaemon(true);
        reader.start();
    }

    private void readEvents() {
        try {
            while (!closed.get()) {
                EventSet events = vm.eventQueue().remove();
                synchronized (this) {
                    boolean stop = false;
                    boolean initial = false;
                    for (Event event : events) {
                        if (event instanceof VMDeathEvent || event instanceof VMDisconnectEvent) {
                            return;
                        }
                        // Hold the first VMStart suspension until configurationDone.
                        if (event instanceof VMStartEvent) initial = true;
                        if (event instanceof ClassPrepareEvent prepared) {
                            registerClass(prepared.referenceType());
                        } else if (!stop && event instanceof LocatableEvent paused) {
                            String reason = event instanceof BreakpointEvent ? "breakpoint"
                                : event instanceof StepEvent ? "step"
                                : event instanceof ExceptionEvent ? "exception" : null;
                            if (reason != null) {
                                stoppedEvents = events;
                                showPause(paused.thread(), reason);
                                if (event instanceof ExceptionEvent exception) currentException = exception;
                                stop = true;
                            }
                        }
                    }
                    if (!stop && !initial) events.resume();
                }
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (VMDisconnectedException ignored) {
            // The terminal's process exit also closes the debugger.
        } finally {
            event("terminated", Map.of());
        }
    }

    private List<Map<String, Object>> setBreakpoints(Path path, String[] lines) {
        List<Breakpoint> previous = breakpoints.remove(path);
        if (previous != null) {
            vm.eventRequestManager().deleteEventRequests(previous.stream().flatMap(bp -> bp.requests().stream()).toList());
        }
        if (lines.length == 0) return List.of();
        List<Breakpoint> entries = Arrays.stream(lines)
            .map(line -> new Breakpoint(nextId++, Integer.parseInt(line), new ArrayList<>())).toList();
        breakpoints.put(path, entries);
        for (ReferenceType type : vm.allClasses()) bind(type, path, entries, false);
        return entries.stream().map(WorkbenchJvmDebugDriver::describe).toList();
    }

    private static Map<String, Object> describe(Breakpoint bp) {
        return Map.of("id", bp.id(), "line", bp.line(), "verified", !bp.requests().isEmpty());
    }

    private void registerClass(ReferenceType type) {
        for (var entry : breakpoints.entrySet()) bind(type, entry.getKey(), entry.getValue(), true);
    }

    private void bind(ReferenceType type, Path path, List<Breakpoint> entries, boolean notify) {
        try {
            if (!type.sourceNames(null).contains(path.getFileName().toString())) return;
            for (Breakpoint bp : entries) {
                boolean bound = !bp.requests().isEmpty();
                for (Location location : type.locationsOfLine(bp.line())) {
                    if (!matches(path, location)) continue;
                    var request = vm.eventRequestManager().createBreakpointRequest(location);
                    request.setSuspendPolicy(EventRequest.SUSPEND_ALL);
                    request.enable();
                    bp.requests().add(request);
                }
                if (notify && !bound && !bp.requests().isEmpty())
                    event("breakpoint", Map.of("reason", "changed", "breakpoint", describe(bp)));
            }
        } catch (AbsentInformationException | ClassNotPreparedException ignored) {
            // Dependencies and classes compiled without line tables have no source positions.
        }
    }

    private boolean matches(Path source, Location location) throws AbsentInformationException {
        Path path = Paths.get(location.sourcePath()).normalize();
        if (source.endsWith(path)) return true;
        return source.equals(entry) && source.getFileName().equals(path.getFileName());
    }

    private String sourcePath(Location location) throws AbsentInformationException {
        for (Path path : breakpoints.keySet()) {
            if (matches(path, location)) return path.toString();
        }
        if (entry != null && matches(entry, location)) return entry.toString();
        Path relative = Paths.get(location.sourcePath()).normalize();
        for (String folder : List.of("", "src/main/java", "src/main/kotlin", "src/test/java", "src/test/kotlin")) {
            Path candidate = root.resolve(folder).resolve(relative).normalize();
            if (candidate.startsWith(root) && Files.isRegularFile(candidate)) return candidate.toString();
        }
        return location.sourceName();
    }

    private void setExceptionPause(boolean enabled) {
        if (exceptionRequest != null) vm.eventRequestManager().deleteEventRequest(exceptionRequest);
        exceptionRequest = enabled ? vm.eventRequestManager().createExceptionRequest(null, false, true) : null;
        if (exceptionRequest != null) {
            exceptionRequest.setSuspendPolicy(EventRequest.SUSPEND_ALL);
            exceptionRequest.enable();
        }
    }

    private void showPause(ThreadReference thread, String reason) {
        clearStep();
        handles.clear();
        stoppedThread = thread;
        event("stopped", Map.of("reason", reason, "threadId", thread.uniqueID(), "allThreadsStopped", true));
    }

    private void pause() {
        if (stoppedThread != null) return;
        vm.suspend();
        var threads = vm.allThreads();
        if (threads.isEmpty()) {
            vm.resume();
            return;
        }
        var thread = threads.stream().filter(candidate -> candidate.name().equals("main"))
            .findFirst().orElse(threads.get(0));
        showPause(thread, "pause");
    }

    private void resume(String action) {
        if (stoppedThread == null) return;
        int depth = switch (action) {
            case "next" -> StepRequest.STEP_OVER;
            case "stepIn" -> StepRequest.STEP_INTO;
            case "stepOut" -> StepRequest.STEP_OUT;
            default -> 0;
        };
        if (depth != 0) {
            stepping = vm.eventRequestManager().createStepRequest(stoppedThread, StepRequest.STEP_LINE, depth);
            for (String platform : List.of("java.*", "javax.*", "jdk.*", "sun.*", "com.sun.*"))
                stepping.addClassExclusionFilter(platform);
            stepping.addCountFilter(1);
            stepping.setSuspendPolicy(EventRequest.SUSPEND_ALL);
            stepping.enable();
        }
        stoppedThread = null;
        currentException = null;
        handles.clear();
        event("continued", Map.of("allThreadsContinued", true));
        if (stoppedEvents == null) vm.resume();
        else stoppedEvents.resume();
        stoppedEvents = null;
    }

    private void clearStep() {
        if (stepping != null) vm.eventRequestManager().deleteEventRequest(stepping);
        stepping = null;
    }

    private int handle(Object value) {
        int id = nextId++;
        handles.put(id, value);
        return id;
    }

    private List<Map<String, Object>> stackTrace() throws IncompatibleThreadStateException {
        if (stoppedThread == null) return List.of();
        var frames = stoppedThread.frames(0, Math.min(80, stoppedThread.frameCount()));
        var result = new ArrayList<Map<String, Object>>(frames.size());
        for (StackFrame frame : frames) {
            Location location = frame.location();
            String source;
            try {
                source = sourcePath(location);
            } catch (AbsentInformationException missing) {
                source = location.declaringType().name();
            }
            result.add(Map.of("id", handle(frame), "name", location.method().name(),
                "line", Math.max(0, location.lineNumber()), "column", 1, "source", Map.of("path", source)));
        }
        return result;
    }

    private Map<String, Object> variable(String name, Value value, String key) {
        String type = value == null ? "null" : value.type().name();
        String text;
        if (value == null) text = "null";
        else if (value instanceof StringReference string) text = json(string.value());
        else if (value instanceof ArrayReference array) text = type + " (" + array.length() + ")";
        else if (value instanceof ObjectReference object) text = type + "@" + object.uniqueID();
        else text = value.toString();
        if (value instanceof StringReference) type = "string";
        else if (value instanceof PrimitiveValue && !(value instanceof BooleanValue)) type = "number";
        int reference = value instanceof ObjectReference && !(value instanceof StringReference) ? handle(value) : 0;
        return Map.of("name", name, key, text, "type", type, "variablesReference", reference);
    }

    private List<Map<String, Object>> variables(Object scope) throws AbsentInformationException {
        var result = new ArrayList<Map<String, Object>>();
        if (scope instanceof StackFrame frame) {
            var locals = frame.visibleVariables();
            var values = frame.getValues(locals);
            for (LocalVariable local : locals) {
                if (result.size() == 501) break;
                result.add(variable(local.name(), values.get(local), "value"));
            }
            if (frame.thisObject() != null) result.add(variable("this", frame.thisObject(), "value"));
        } else if (scope instanceof ArrayReference array) {
            var values = array.getValues(0, Math.min(array.length(), 501));
            for (int index = 0; index < values.size(); index++)
                result.add(variable("[" + index + "]", values.get(index), "value"));
        } else if (scope instanceof ObjectReference object) {
            var fields = object.referenceType().allFields().stream().limit(501).toList();
            var values = object.getValues(fields);
            for (Field field : fields) result.add(variable(field.name(), values.get(field), "value"));
        }
        return result;
    }

    private Map<String, Object> evaluate(String expression, int frameId) throws Exception {
        if (!(handles.get(frameId) instanceof StackFrame frame) || !expression.matches("[\\p{L}_$][\\p{L}\\p{N}_$]*"))
            throw new IllegalArgumentException("Expected a local variable name");
        LocalVariable local = frame.visibleVariableByName(expression);
        if (local == null && !expression.equals("this")) throw new IllegalArgumentException(expression);
        return variable(expression, local == null ? frame.thisObject() : frame.getValue(local), "result");
    }

    private synchronized void disconnect() {
        if (!closed.compareAndSet(false, true) || vm == null) return;
        try {
            vm.dispose();
        } catch (VMDisconnectedException ignored) {
            // The program already exited.
        }
    }

    private void event(String event, Map<String, Object> body) {
        write(Map.of("type", "event", "event", event, "body", body));
    }

    private void write(Object message) {
        out.println(json(message));
    }

    private static String json(Object value) {
        if (value instanceof Map<?, ?> map) {
            var fields = new StringJoiner(",", "{", "}");
            map.forEach((key, item) -> fields.add(json(key.toString()) + ":" + json(item)));
            return fields.toString();
        }
        if (value instanceof Iterable<?> items) {
            var elements = new StringJoiner(",", "[", "]");
            for (Object item : items) elements.add(json(item));
            return elements.toString();
        }
        if (!(value instanceof String text)) return String.valueOf(value);
        var escaped = new StringBuilder("\"");
        for (int index = 0; index < text.length(); index++) {
            char character = text.charAt(index);
            if (character == '"' || character == '\\') escaped.append('\\').append(character);
            else if (character < 32) escaped.append(String.format("\\u%04x", (int) character));
            else escaped.append(character);
        }
        return escaped.append('"').toString();
    }
}
