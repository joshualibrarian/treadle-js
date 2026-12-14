// Writes each result in test/fdlibm.fixture.json from java.lang.StrictMath, for the arguments it lists: `java scripts/fdlibm-fixture.java`.
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class FdlibmFixture {
    private static final Pattern SECTION = Pattern.compile("^  \"(exp|log|log10|pow)\": \\[");
    private static final Pattern ROW = Pattern.compile("^(\\s*)\\[((?:\"[0-9a-f]{16}\",?)+)\\](,?)$");

    public static void main(String[] args) throws Exception {
        Path fixture = Path.of(args.length > 0 ? args[0] : "test/fdlibm.fixture.json");
        List<String> written = new ArrayList<>();
        String section = null;
        for (String line : Files.readAllLines(fixture)) {
            Matcher opened = SECTION.matcher(line);
            if (opened.find()) section = opened.group(1);
            Matcher row = ROW.matcher(line);
            if (section == null || !row.matches()) {
                written.add(line);
                continue;
            }
            String[] hex = row.group(2).replace("\"", "").split(",");
            double[] arguments = new double[hex.length - 1];
            for (int index = 0; index < arguments.length; index++) arguments[index] = fromBits(hex[index]);
            String result = bits(answer(section, arguments));
            StringBuilder rewritten = new StringBuilder(row.group(1)).append('[');
            for (int index = 0; index < arguments.length; index++) rewritten.append('"').append(hex[index]).append("\",");
            written.add(rewritten.append('"').append(result).append("\"]").append(row.group(3)).toString());
        }
        Files.write(fixture, written);
    }

    private static double answer(String section, double[] arguments) {
        return switch (section) {
            case "exp" -> StrictMath.exp(arguments[0]);
            case "log" -> StrictMath.log(arguments[0]);
            case "log10" -> StrictMath.log10(arguments[0]);
            case "pow" -> StrictMath.pow(arguments[0], arguments[1]);
            default -> throw new IllegalArgumentException(section);
        };
    }

    private static double fromBits(String hex) {
        return Double.longBitsToDouble(Long.parseUnsignedLong(hex, 16));
    }

    private static String bits(double value) {
        return String.format("%016x", Double.doubleToRawLongBits(value));
    }
}
