import AreaChartDefault, { type DataPoint } from "@/components/charts/area-chart"
import { ChartCard } from "@/components/routes/system/chart-card"
import { decimalString } from "@/lib/utils"
import type { ChartData, ChartTimes } from "@/types"

type ChartSample = { created: number } & Record<string, number | null>

const chartTimeByHours: Record<number, ChartTimes> = { 1: "1h", 24: "24h", 168: "1w", 720: "30d" }

export function MonitoringChart({
	title,
	data,
	series,
	hours,
	format = decimalString,
}: {
	title: string
	data: ChartSample[]
	series: Array<{ key: string; label: string; color: number }>
	hours: number
	format?: (value: number) => string
}) {
	const chartData: ChartData = {
		orientation: "left",
		chartTime: chartTimeByHours[hours] ?? "24h",
		agentVersion: { major: 0, minor: 0, patch: 0 },
		containerData: [],
		systemStats: [],
	}
	const dataPoints: DataPoint<ChartSample>[] = series.map(({ key, label, color }) => ({
		label,
		dataKey: (sample) => sample[key],
		color,
		opacity: 0.13,
	}))
	return (
		<ChartCard title={title} description={null} legend={series.length > 1} empty={!data.length}>
			<AreaChartDefault
				chartData={chartData}
				customData={data}
				dataPoints={dataPoints}
				legend={series.length > 1}
				tickFormatter={(value) => format(value)}
				contentFormatter={(item) => (item.value == null ? "—" : format(item.value))}
			/>
		</ChartCard>
	)
}
