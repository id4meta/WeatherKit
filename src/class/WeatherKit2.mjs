import { FlatBufferRootProcessor } from "@nsnanocat/flatbuffer-root";
import { WK2 } from "@nsringo/weatherkit";
import database from "../function/database.mjs";
import { createUuidOffset, decodeUuid } from "../function/uuid.mjs";

/**
 * 使用 Weather 根模型和产品 codec 配置通用根表处理器。
 * Configure the generic root-table processor with the Weather model and product codecs.
 */
let processor;
const getProcessor = () => (processor ??= new FlatBufferRootProcessor({
    codecs: {
        airQuality: { decode: decodeAirQuality, encode: encodeAirQuality, tableClass: WK2.AirQuality },
        currentWeather: { decode: decodeCurrentWeather, encode: encodeCurrentWeather, tableClass: WK2.CurrentWeatherData },
        forecastDaily: { decode: decodeForecastDaily, encode: encodeForecastDaily, tableClass: WK2.DailyForecastData },
        forecastHourly: { decode: decodeForecastHourly, encode: encodeForecastHourly, tableClass: WK2.HourlyForecastData },
        forecastNextHour: { decode: decodeForecastNextHour, encode: encodeForecastNextHour, tableClass: WK2.NextHourForecastData },
        historicalComparisons: { decode: decodeHistoricalComparisons, encode: encodeHistoricalComparisons, tableClass: WK2.HistoricalComparison },
        locationInfo: { decode: decodeLocationInfo, encode: encodeLocationInfo, tableClass: WK2.LocationInfo },
        news: { decode: decodeNews, encode: encodeNews, tableClass: WK2.News },
        weatherAlerts: { decode: decodeWeatherAlerts, encode: encodeWeatherAlerts, tableClass: WK2.WeatherAlertCollectionData },
        weatherChanges: { decode: decodeWeatherChanges, encode: encodeWeatherChanges, tableClass: WK2.WeatherChanges },
    },
    configurableRootNames: database.WeatherKit.Settings.DataSets,
    name: "WeatherKit2",
    rootClass: WK2.Weather,
}));

// 懒初始化门面：首次编解码才注册 codec，默认导出身份稳定。
const WeatherKit2 = {
    decode: (...args) => getProcessor().decode(...args),
    encode: (...args) => getProcessor().encode(...args),
    decodeWithReport: (...args) => getProcessor().decodeWithReport(...args),
};
export default WeatherKit2;

/**
 * 编码 air quality 产品表。 / Encode the air quality product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeAirQuality(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    const pollutantsOffset = WK2.AirQuality.createPollutantsVector(
        builder,
        (data.pollutants ?? []).map(p => WK2.Pollutant.createPollutant(builder, WK2.PollutantType[p.pollutantType], p.amount, WK2.UnitType[p.units])),
    );
    const scaleOffset = builder.createString(data.scale);
    return WK2.AirQuality.createAirQuality(builder, metadataOffset, data.categoryIndex, data.index, data.isSignificant, pollutantsOffset, WK2.ComparisonTrend[data.previousDayComparison], WK2.PollutantType[data.primaryPollutant], scaleOffset);
}

/**
 * 编码 current weather 产品表。 / Encode the current weather product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeCurrentWeather(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    const precipitationAmountNext1hByTypeOffset = WK2.CurrentWeatherData.createPrecipitationAmountNext1hByTypeVector(
        builder,
        (data.precipitationAmountNext1hByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
    );
    const precipitationAmountNext24hByTypeOffset = WK2.CurrentWeatherData.createPrecipitationAmountNext24hByTypeVector(
        builder,
        (data.precipitationAmountNext24hByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
    );
    const precipitationAmountNext6hByTypeOffset = WK2.CurrentWeatherData.createPrecipitationAmountNext6hByTypeVector(
        builder,
        (data.precipitationAmountNext6hByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
    );
    const precipitationAmountPrevious1hByTypeOffset = WK2.CurrentWeatherData.createPrecipitationAmountPrevious1hByTypeVector(
        builder,
        (data.precipitationAmountPrevious1hByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
    );
    const precipitationAmountPrevious24hByTypeOffset = WK2.CurrentWeatherData.createPrecipitationAmountPrevious24hByTypeVector(
        builder,
        (data.precipitationAmountPrevious24hByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
    );
    const precipitationAmountPrevious6hByTypeOffset = WK2.CurrentWeatherData.createPrecipitationAmountPrevious6hByTypeVector(
        builder,
        (data.precipitationAmountPrevious6hByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
    );
    return WK2.CurrentWeatherData.createCurrentWeatherData(
        builder,
        metadataOffset,
        data.asOf,
        data.cloudCover,
        data.cloudCoverLowAltPct,
        data.cloudCoverMidAltPct,
        data.cloudCoverHighAltPct,
        WK2.WeatherCondition[data.conditionCode],
        data.daylight,
        data.humidity,
        data.perceivedPrecipitationIntensity,
        data.precipitationAmount1h,
        data.precipitationAmount6h,
        data.precipitationAmount24h,
        data.precipitationAmountNext1h,
        data.precipitationAmountNext6h,
        data.precipitationAmountNext24h,
        precipitationAmountNext1hByTypeOffset,
        precipitationAmountNext6hByTypeOffset,
        precipitationAmountNext24hByTypeOffset,
        precipitationAmountPrevious1hByTypeOffset,
        precipitationAmountPrevious6hByTypeOffset,
        precipitationAmountPrevious24hByTypeOffset,
        data.precipitationIntensity,
        data.pressure,
        WK2.PressureTrend[data.pressureTrend],
        data.snowfallAmount1h,
        data.snowfallAmount6h,
        data.snowfallAmount24h,
        data.snowfallAmountNext1h,
        data.snowfallAmountNext6h,
        data.snowfallAmountNext24h,
        data.temperature,
        data.temperatureApparent,
        data.unknown34,
        data.temperatureDewPoint,
        data.uvIndex,
        data.visibility,
        data.windDirection,
        data.windGust,
        data.windSpeed,
    );
}

/**
 * 编码 daily forecast 产品表。 / Encode the daily forecast product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeForecastDaily(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    const daysOffsets = (data.days ?? []).map(day => {
        const Offsets = {};
        Offsets.precipitationAmountByTypeOffest = WK2.DayWeatherConditions.createPrecipitationAmountByTypeVector(
            builder,
            (day.precipitationAmountByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
        );
        if (day.daytimeForecast) {
            Offsets.daytimeForecastPrecipitationAmountByTypeOffest = WK2.DayPartForecast.createPrecipitationAmountByTypeVector(
                builder,
                (day.daytimeForecast.precipitationAmountByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
            );
            Offsets.daytimeForecastOffset = WK2.DayPartForecast.createDayPartForecast(
                builder,
                day.daytimeForecast.forecastStart,
                day.daytimeForecast.forecastEnd,
                day.daytimeForecast.cloudCover,
                day.daytimeForecast.cloudCoverLowAltPct,
                day.daytimeForecast.cloudCoverMidAltPct,
                day.daytimeForecast.cloudCoverHighAltPct,
                WK2.WeatherCondition[day.daytimeForecast.conditionCode],
                day.daytimeForecast.humidity,
                day.daytimeForecast.humidityMax,
                day.daytimeForecast.humidityMin,
                day.daytimeForecast.precipitationAmount,
                Offsets.daytimeForecastPrecipitationAmountByTypeOffest,
                day.daytimeForecast.precipitationChance,
                WK2.PrecipitationType[day.daytimeForecast.precipitationType],
                day.daytimeForecast.snowfallAmount,
                day.daytimeForecast.temperatureMax,
                day.daytimeForecast.temperatureMin,
                day.daytimeForecast.visibilityMax,
                day.daytimeForecast.visibilityMin,
                day.daytimeForecast.windDirection,
                day.daytimeForecast.windGustSpeedMax,
                day.daytimeForecast.windSpeed,
                day.daytimeForecast.windSpeedMax,
                day.daytimeForecast.precipitationIntensityMax,
                day.daytimeForecast.perceivedPrecipitationIntensityMax,
                day.daytimeForecast.uvIndexMin,
                day.daytimeForecast.uvIndexMax,
                day.daytimeForecast.temperatureApparentMin,
                day.daytimeForecast.temperatureApparentMax,
                day.daytimeForecast.daylight,
            );
        }
        if (day.overnightForecast) {
            Offsets.overnightForecastPrecipitationAmountByTypeOffest = WK2.DayPartForecast.createPrecipitationAmountByTypeVector(
                builder,
                (day.overnightForecast.precipitationAmountByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
            );
            Offsets.overnightForecastOffset = WK2.DayPartForecast.createDayPartForecast(
                builder,
                day.overnightForecast.forecastStart,
                day.overnightForecast.forecastEnd,
                day.overnightForecast.cloudCover,
                day.overnightForecast.cloudCoverLowAltPct,
                day.overnightForecast.cloudCoverMidAltPct,
                day.overnightForecast.cloudCoverHighAltPct,
                WK2.WeatherCondition[day.overnightForecast.conditionCode],
                day.overnightForecast.humidity,
                day.overnightForecast.humidityMax,
                day.overnightForecast.humidityMin,
                day.overnightForecast.precipitationAmount,
                Offsets.overnightForecastPrecipitationAmountByTypeOffest,
                day.overnightForecast.precipitationChance,
                WK2.PrecipitationType[day.overnightForecast.precipitationType],
                day.overnightForecast.snowfallAmount,
                day.overnightForecast.temperatureMax,
                day.overnightForecast.temperatureMin,
                day.overnightForecast.visibilityMax,
                day.overnightForecast.visibilityMin,
                day.overnightForecast.windDirection,
                day.overnightForecast.windGustSpeedMax,
                day.overnightForecast.windSpeed,
                day.overnightForecast.windSpeedMax,
                day.overnightForecast.precipitationIntensityMax,
                day.overnightForecast.perceivedPrecipitationIntensityMax,
                day.overnightForecast.uvIndexMin,
                day.overnightForecast.uvIndexMax,
                day.overnightForecast.temperatureApparentMin,
                day.overnightForecast.temperatureApparentMax,
                day.overnightForecast.daylight,
            );
        }
        if (day.restOfDayForecast) {
            Offsets.restOfDayForecastPrecipitationAmountByTypeOffest = WK2.DayPartForecast.createPrecipitationAmountByTypeVector(
                builder,
                (day.restOfDayForecast.precipitationAmountByType ?? []).map(p => WK2.PrecipitationAmountByType.createPrecipitationAmountByType(builder, WK2.PrecipitationType[p.precipitationType], p.expected, p.minimumSnow, p.maximumSnow, p.expectedSnow)),
            );
            Offsets.restOfDayForecastOffset = WK2.DayPartForecast.createDayPartForecast(
                builder,
                day.restOfDayForecast.forecastStart,
                day.restOfDayForecast.forecastEnd,
                day.restOfDayForecast.cloudCover,
                day.restOfDayForecast.cloudCoverLowAltPct,
                day.restOfDayForecast.cloudCoverMidAltPct,
                day.restOfDayForecast.cloudCoverHighAltPct,
                WK2.WeatherCondition[day.restOfDayForecast.conditionCode],
                day.restOfDayForecast.humidity,
                day.restOfDayForecast.humidityMax,
                day.restOfDayForecast.humidityMin,
                day.restOfDayForecast.precipitationAmount,
                Offsets.restOfDayForecastPrecipitationAmountByTypeOffest,
                day.restOfDayForecast.precipitationChance,
                WK2.PrecipitationType[day.restOfDayForecast.precipitationType],
                day.restOfDayForecast.snowfallAmount,
                day.restOfDayForecast.temperatureMax,
                day.restOfDayForecast.temperatureMin,
                day.restOfDayForecast.visibilityMax,
                day.restOfDayForecast.visibilityMin,
                day.restOfDayForecast.windDirection,
                day.restOfDayForecast.windGustSpeedMax,
                day.restOfDayForecast.windSpeed,
                day.restOfDayForecast.windSpeedMax,
                day.restOfDayForecast.precipitationIntensityMax,
                day.restOfDayForecast.perceivedPrecipitationIntensityMax,
                day.restOfDayForecast.uvIndexMin,
                day.restOfDayForecast.uvIndexMax,
                day.restOfDayForecast.temperatureApparentMin,
                day.restOfDayForecast.temperatureApparentMax,
                day.restOfDayForecast.daylight,
            );
        }
        WK2.DayWeatherConditions.startDayWeatherConditions(builder);
        WK2.DayWeatherConditions.addForecastStart(builder, day.forecastStart);
        WK2.DayWeatherConditions.addForecastEnd(builder, day.forecastEnd);
        WK2.DayWeatherConditions.addConditionCode(builder, WK2.WeatherCondition[day.conditionCode]);
        WK2.DayWeatherConditions.addHumidityMax(builder, day.humidityMax);
        WK2.DayWeatherConditions.addHumidityMin(builder, day.humidityMin);
        WK2.DayWeatherConditions.addMaxUvIndex(builder, day.maxUvIndex);
        WK2.DayWeatherConditions.addMoonPhase(builder, WK2.MoonPhase[day.moonPhase]);
        WK2.DayWeatherConditions.addMoonrise(builder, day.moonrise);
        WK2.DayWeatherConditions.addMoonset(builder, day.moonset);
        WK2.DayWeatherConditions.addPrecipitationAmount(builder, day.precipitationAmount);
        WK2.DayWeatherConditions.addPrecipitationAmountByType(builder, Offsets.precipitationAmountByTypeOffest);
        WK2.DayWeatherConditions.addPrecipitationChance(builder, day.precipitationChance);
        WK2.DayWeatherConditions.addPrecipitationType(builder, WK2.PrecipitationType[day.precipitationType]);
        WK2.DayWeatherConditions.addSnowfallAmount(builder, day.snowfallAmount);
        WK2.DayWeatherConditions.addSolarMidnight(builder, day.solarMidnight);
        WK2.DayWeatherConditions.addSolarNoon(builder, day.solarNoon);
        WK2.DayWeatherConditions.addSunrise(builder, day.sunrise);
        WK2.DayWeatherConditions.addSunriseCivil(builder, day.sunriseCivil);
        WK2.DayWeatherConditions.addSunriseNautical(builder, day.sunriseNautical);
        WK2.DayWeatherConditions.addSunriseAstronomical(builder, day.sunriseAstronomical);
        WK2.DayWeatherConditions.addSunset(builder, day.sunset);
        WK2.DayWeatherConditions.addSunsetCivil(builder, day.sunsetCivil);
        WK2.DayWeatherConditions.addSunsetNautical(builder, day.sunsetNautical);
        WK2.DayWeatherConditions.addSunsetAstronomical(builder, day.sunsetAstronomical);
        WK2.DayWeatherConditions.addTemperatureMax(builder, day.temperatureMax);
        WK2.DayWeatherConditions.addTemperatureMaxTime(builder, day.temperatureMaxTime);
        WK2.DayWeatherConditions.addTemperatureMin(builder, day.temperatureMin);
        WK2.DayWeatherConditions.addTemperatureMinTime(builder, day.temperatureMinTime);
        WK2.DayWeatherConditions.addVisibilityMax(builder, day.visibilityMax);
        WK2.DayWeatherConditions.addVisibilityMin(builder, day.visibilityMin);
        WK2.DayWeatherConditions.addWindGustSpeedMax(builder, day.windGustSpeedMax);
        WK2.DayWeatherConditions.addWindSpeedAvg(builder, day.windSpeedAvg);
        WK2.DayWeatherConditions.addWindSpeedMax(builder, day.windSpeedMax);
        if (day.daytimeForecast) WK2.DayWeatherConditions.addDaytimeForecast(builder, Offsets.daytimeForecastOffset);
        if (day.overnightForecast) WK2.DayWeatherConditions.addOvernightForecast(builder, Offsets.overnightForecastOffset);
        if (day.restOfDayForecast) WK2.DayWeatherConditions.addRestOfDayForecast(builder, Offsets.restOfDayForecastOffset);
        return WK2.DayWeatherConditions.endDayWeatherConditions(builder);
    });
    const daysOffset = WK2.DailyForecastData.createDaysVector(builder, daysOffsets);
    return WK2.DailyForecastData.createDailyForecastData(builder, metadataOffset, daysOffset);
}

/**
 * 编码 hourly forecast 产品表。 / Encode the hourly forecast product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeForecastHourly(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    const hoursOffsets = (data.hours ?? []).map(hour =>
        WK2.HourWeatherConditions.createHourWeatherConditions(
            builder,
            hour.forecastStart,
            hour.cloudCover,
            hour.cloudCoverLowAltPct,
            hour.cloudCoverMidAltPct,
            hour.cloudCoverHighAltPct,
            WK2.WeatherCondition[hour.conditionCode],
            hour.daylight,
            hour.humidity,
            hour.perceivedPrecipitationIntensity,
            hour.precipitationAmount,
            hour.precipitationIntensity,
            hour.precipitationChance,
            WK2.PrecipitationType[hour.precipitationType],
            hour.pressure,
            WK2.PressureTrend[hour.pressureTrend],
            hour.snowfallAmount,
            hour.snowfallIntensity,
            hour.temperature,
            hour.temperatureApparent,
            hour.unknown20,
            hour.temperatureDewPoint,
            hour.uvIndex,
            hour.visibility,
            hour.windDirection,
            hour.windGust,
            hour.windSpeed,
        ),
    );
    const hoursOffset = WK2.HourlyForecastData.createHoursVector(builder, hoursOffsets);
    return WK2.HourlyForecastData.createHourlyForecastData(builder, metadataOffset, hoursOffset);
}

/**
 * 编码 next-hour precipitation 产品表。 / Encode the next-hour precipitation product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeForecastNextHour(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    // 防御第三方数据：未知枚举传给 FlatBuffer 会静默编码为 CLEAR。
    // Defend against third-party data: unknown enums would otherwise be silently encoded as CLEAR.
    const conditionOffsets = (data.condition ?? [])
        .filter(condition => [condition.beginCondition, condition.endCondition].every(value => typeof WK2.ConditionType[value] === "number"))
        .map(condition => {
            const parametersOffsets = (condition.parameters ?? []).map(parameter => WK2.Parameter.createParameter(builder, WK2.ParameterType[parameter.type], parameter.date));
            const parametersOffset = WK2.Condition.createParametersVector(builder, parametersOffsets);
            return WK2.Condition.createCondition(builder, condition.startTime, condition.endTime, WK2.ForecastToken[condition.forecastToken], WK2.ConditionType[condition.beginCondition], WK2.ConditionType[condition.endCondition], parametersOffset);
        });
    const conditionOffset = WK2.NextHourForecastData.createConditionVector(builder, conditionOffsets);
    const summaryOffsets = (data.summary ?? []).map(summary => WK2.ForecastPeriodSummary.createForecastPeriodSummary(builder, summary.startTime, summary.endTime, WK2.PrecipitationType[summary.condition], summary.precipitationChance, summary.precipitationIntensity));
    const summaryOffset = WK2.NextHourForecastData.createSummaryVector(builder, summaryOffsets);
    const minutesOffsets = (data.minutes ?? []).map(minute => WK2.Common.ForecastMinute.createForecastMinute(builder, minute.startTime, minute.precipitationChance, minute.precipitationIntensity, minute.perceivedPrecipitationIntensity));
    const minutesOffset = WK2.NextHourForecastData.createMinutesVector(builder, minutesOffsets);
    return WK2.NextHourForecastData.createNextHourForecastData(builder, metadataOffset, conditionOffset, summaryOffset, data.forecastStart, data.forecastEnd, minutesOffset);
}

/**
 * 编码 news 产品表。 / Encode the news product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeNews(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    const placementsOffsets = (data.placements ?? []).map(placement => {
        const articlesOffsets = (placement.articles ?? []).map(article => {
            const alertIdsOffsets = (article.alertIds ?? []).map(alertId => createUuidOffset(builder, alertId)).filter(Boolean);
            const alertIdsOffset = WK2.Articles.createAlertIdsVector(builder, alertIdsOffsets);
            const headlineOverrideOffset = builder.createString(article.headlineOverride);
            const idOffset = builder.createString(article.id);
            const localeOffset = builder.createString(article.locale);
            const phenomenaOffset = WK2.Articles.createPhenomenaVector(
                builder,
                (article.phenomena ?? []).map(phenomena => builder.createString(phenomena)),
            );
            const supportedStorefrontsOffset = WK2.Articles.createSupportedStorefrontsVector(
                builder,
                (article.supportedStorefronts ?? []).map(supportedStorefront => builder.createString(supportedStorefront)),
            );
            return WK2.Articles.createArticles(builder, idOffset, supportedStorefrontsOffset, alertIdsOffset, phenomenaOffset, headlineOverrideOffset, localeOffset);
        });
        const articlesOffset = WK2.Placement.createArticlesVector(builder, articlesOffsets);
        return WK2.Placement.createPlacement(builder, placement.priority, articlesOffset, WK2.PlacementType[placement.placement]);
    });
    const placementsOffset = WK2.News.createPlacementsVector(builder, placementsOffsets);
    return WK2.News.createNews(builder, metadataOffset, placementsOffset);
}

/**
 * 编码 weather alerts 产品表。 / Encode the weather alerts product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeWeatherAlerts(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    const alertsOffsets = (data.alerts ?? []).map(alert => {
        const responsesOffsets = (alert.responses ?? []).map(response => WK2.ResponseType[response]);
        const responsesOffset = WK2.WeatherAlertSummary.createResponsesVector(builder, responsesOffsets);
        const idOffset = createUuidOffset(builder, alert.id);
        const areaIdOffset = builder.createString(alert.areaId);
        const areaNameOffset = builder.createString(alert.areaName);
        const attributionUrlOffset = builder.createString(alert.attributionUrl);
        const countryCodeOffset = builder.createString(alert.countryCode);
        const descriptionOffset = builder.createString(alert.description);
        const tokenOffset = builder.createString(alert.token);
        const detailsUrlOffset = builder.createString(alert.detailsUrl);
        const phenomenonOffset = builder.createString(alert.phenomenon);
        const sourceOffset = builder.createString(alert.source);
        const eventSourceOffset = builder.createString(alert.eventSource);
        return WK2.WeatherAlertSummary.createWeatherAlertSummary(
            builder,
            idOffset,
            areaIdOffset,
            areaNameOffset,
            attributionUrlOffset,
            countryCodeOffset,
            descriptionOffset,
            tokenOffset,
            alert.effectiveTime,
            alert.expireTime,
            alert.issuedTime,
            alert.eventOnsetTime,
            alert.eventEndTime,
            detailsUrlOffset,
            phenomenonOffset,
            WK2.Severity[alert.severity],
            WK2.SignificanceType[alert.significance],
            sourceOffset,
            eventSourceOffset,
            WK2.Urgency[alert.urgency],
            WK2.Certainty[alert.certainty],
            WK2.ImportanceType[alert.importance],
            responsesOffset,
            alert.unknown23,
            alert.unknown24,
            alert.unknown25,
            alert.unknown26,
        );
    });
    const alertsOffset = WK2.WeatherAlertCollectionData.createAlertsVector(builder, alertsOffsets);
    const detailsUrlOffset = builder.createString(data.detailsUrl);
    return WK2.WeatherAlertCollectionData.createWeatherAlertCollectionData(builder, metadataOffset, detailsUrlOffset, alertsOffset);
}

/**
 * 编码 weather changes 产品表。 / Encode the weather changes product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeWeatherChanges(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    const changesOffsets = (data.changes ?? []).map(change => WK2.Change.createChange(builder, change.forecastStart, change.forecastEnd, WK2.Direction[change.maxTemperatureChange], WK2.Direction[change.minTemperatureChange], WK2.Direction[change.dayPrecipitationChange], WK2.Direction[change.nightPrecipitationChange]));
    const changesOffset = WK2.WeatherChanges.createChangesVector(builder, changesOffsets);
    return WK2.WeatherChanges.createWeatherChanges(builder, metadataOffset, data.forecastStart, data.forecastEnd, changesOffset);
}

/**
 * 编码 historical comparisons 产品表。 / Encode the historical comparisons product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeHistoricalComparisons(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    const comparisonsOffsets = (data.comparisons ?? []).map(comparison => WK2.Comparison.createComparison(builder, WK2.ComparisonType[comparison.condition], comparison.currentValue, comparison.baselineValue, WK2.Deviation[comparison.deviation], comparison.baselineType, comparison.baselineStartDate));
    const comparisonsOffset = WK2.HistoricalComparison.createComparisonsVector(builder, comparisonsOffsets);
    return WK2.HistoricalComparison.createHistoricalComparison(builder, metadataOffset, comparisonsOffset);
}

/**
 * 编码 location info 产品表。 / Encode the location info product table.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} data - 业务对象 / Payload.
 * @returns {number} 产品表偏移 / Table offset.
 */
function encodeLocationInfo(builder, data) {
    const metadataOffset = encodeMetadata(builder, data.metadata);
    return WK2.LocationInfo.createLocationInfo(builder, metadataOffset, builder.createString(data.preciseName), builder.createString(data.countryCode), builder.createString(data.timeZone), builder.createString(data.primaryName));
}

// PERF-4：以下 decode* 热循环在循环顶部缓存表实例（const item 等）并缓存向量长度，
// 避免逐字段重复 Table.items(i) 分配新表对象；字段顺序与解码结果与逐字段访问完全一致。

/**
 * 解码 air quality 产品表。 / Decode the air quality product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeAirQuality(data) {
    const AirQualityData = data;
    data = {
        metadata: decodeMetadata(AirQualityData.metadata()),
        categoryIndex: AirQualityData.categoryIndex(),
        index: AirQualityData.index(),
        isSignificant: AirQualityData.isSignificant(),
        pollutants: [],
        previousDayComparison: WK2.ComparisonTrend[AirQualityData.previousDayComparison()],
        primaryPollutant: WK2.PollutantType[AirQualityData.primaryPollutant()],
        scale: AirQualityData.scale(),
    };
    for (let i = 0, pollutantsLength = AirQualityData.pollutantsLength(); i < pollutantsLength; i++) {
        const item = AirQualityData.pollutants(i);
        data.pollutants.push({
            amount: item.amount(),
            pollutantType: WK2.PollutantType[item.pollutantType()],
            units: WK2.UnitType[item.units()],
        });
    }
    return data;
}

/**
 * 解码 current weather 产品表。 / Decode the current weather product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeCurrentWeather(data) {
    const CurrentWeatherData = data;
    data = {
        metadata: decodeMetadata(CurrentWeatherData.metadata()),
        asOf: CurrentWeatherData.asOf(),
        cloudCover: CurrentWeatherData.cloudCover(),
        cloudCoverHighAltPct: CurrentWeatherData.cloudCoverHighAltPct(),
        cloudCoverLowAltPct: CurrentWeatherData.cloudCoverLowAltPct(),
        cloudCoverMidAltPct: CurrentWeatherData.cloudCoverMidAltPct(),
        conditionCode: WK2.WeatherCondition[CurrentWeatherData.conditionCode()],
        daylight: CurrentWeatherData.daylight(),
        humidity: CurrentWeatherData.humidity(),
        perceivedPrecipitationIntensity: CurrentWeatherData.perceivedPrecipitationIntensity(),
        precipitationAmount1h: CurrentWeatherData.precipitationAmount1h(),
        precipitationAmount24h: CurrentWeatherData.precipitationAmount24h(),
        precipitationAmount6h: CurrentWeatherData.precipitationAmount6h(),
        precipitationAmountNext1h: CurrentWeatherData.precipitationAmountNext1h(),
        precipitationAmountNext1hByType: [],
        precipitationAmountNext24h: CurrentWeatherData.precipitationAmountNext24h(),
        precipitationAmountNext24hByType: [],
        precipitationAmountNext6h: CurrentWeatherData.precipitationAmountNext6h(),
        precipitationAmountNext6hByType: [],
        precipitationAmountPrevious1hByType: [],
        precipitationAmountPrevious24hByType: [],
        precipitationAmountPrevious6hByType: [],
        precipitationIntensity: CurrentWeatherData.precipitationIntensity(),
        pressure: CurrentWeatherData.pressure(),
        pressureTrend: WK2.PressureTrend[CurrentWeatherData.pressureTrend()],
        snowfallAmount1h: CurrentWeatherData.snowfallAmount1h(),
        snowfallAmount24h: CurrentWeatherData.snowfallAmount24h(),
        snowfallAmount6h: CurrentWeatherData.snowfallAmount6h(),
        snowfallAmountNext1h: CurrentWeatherData.snowfallAmountNext1h(),
        snowfallAmountNext24h: CurrentWeatherData.snowfallAmountNext24h(),
        snowfallAmountNext6h: CurrentWeatherData.snowfallAmountNext6h(),
        temperature: CurrentWeatherData.temperature(),
        temperatureApparent: CurrentWeatherData.temperatureApparent(),
        unknown34: CurrentWeatherData.unknown34(),
        temperatureDewPoint: CurrentWeatherData.temperatureDewPoint(),
        uvIndex: CurrentWeatherData.uvIndex(),
        visibility: CurrentWeatherData.visibility(),
        windDirection: CurrentWeatherData.windDirection(),
        windGust: CurrentWeatherData.windGust(),
        windSpeed: CurrentWeatherData.windSpeed(),
    };
    for (let i = 0, precipitationAmountNext1hByTypeLength = CurrentWeatherData.precipitationAmountNext1hByTypeLength(); i < precipitationAmountNext1hByTypeLength; i++) {
        const item = CurrentWeatherData.precipitationAmountNext1hByType(i);
        data.precipitationAmountNext1hByType.push({
            expected: item.expected(),
            expectedSnow: item.expectedSnow(),
            maximumSnow: item.maximumSnow(),
            minimumSnow: item.minimumSnow(),
            precipitationType: WK2.PrecipitationType[item.precipitationType()],
        });
    }
    for (let i = 0, precipitationAmountNext24hByTypeLength = CurrentWeatherData.precipitationAmountNext24hByTypeLength(); i < precipitationAmountNext24hByTypeLength; i++) {
        const item = CurrentWeatherData.precipitationAmountNext24hByType(i);
        data.precipitationAmountNext24hByType.push({
            expected: item.expected(),
            expectedSnow: item.expectedSnow(),
            maximumSnow: item.maximumSnow(),
            minimumSnow: item.minimumSnow(),
            precipitationType: WK2.PrecipitationType[item.precipitationType()],
        });
    }
    for (let i = 0, precipitationAmountNext6hByTypeLength = CurrentWeatherData.precipitationAmountNext6hByTypeLength(); i < precipitationAmountNext6hByTypeLength; i++) {
        const item = CurrentWeatherData.precipitationAmountNext6hByType(i);
        data.precipitationAmountNext6hByType.push({
            expected: item.expected(),
            expectedSnow: item.expectedSnow(),
            maximumSnow: item.maximumSnow(),
            minimumSnow: item.minimumSnow(),
            precipitationType: WK2.PrecipitationType[item.precipitationType()],
        });
    }
    for (let i = 0, precipitationAmountPrevious1hByTypeLength = CurrentWeatherData.precipitationAmountPrevious1hByTypeLength(); i < precipitationAmountPrevious1hByTypeLength; i++) {
        const item = CurrentWeatherData.precipitationAmountPrevious1hByType(i);
        data.precipitationAmountPrevious1hByType.push({
            expected: item.expected(),
            expectedSnow: item.expectedSnow(),
            maximumSnow: item.maximumSnow(),
            minimumSnow: item.minimumSnow(),
            precipitationType: WK2.PrecipitationType[item.precipitationType()],
        });
    }
    for (let i = 0, precipitationAmountPrevious24hByTypeLength = CurrentWeatherData.precipitationAmountPrevious24hByTypeLength(); i < precipitationAmountPrevious24hByTypeLength; i++) {
        const item = CurrentWeatherData.precipitationAmountPrevious24hByType(i);
        data.precipitationAmountPrevious24hByType.push({
            expected: item.expected(),
            expectedSnow: item.expectedSnow(),
            maximumSnow: item.maximumSnow(),
            minimumSnow: item.minimumSnow(),
            precipitationType: WK2.PrecipitationType[item.precipitationType()],
        });
    }
    for (let i = 0, precipitationAmountPrevious6hByTypeLength = CurrentWeatherData.precipitationAmountPrevious6hByTypeLength(); i < precipitationAmountPrevious6hByTypeLength; i++) {
        const item = CurrentWeatherData.precipitationAmountPrevious6hByType(i);
        data.precipitationAmountPrevious6hByType.push({
            expected: item.expected(),
            expectedSnow: item.expectedSnow(),
            maximumSnow: item.maximumSnow(),
            minimumSnow: item.minimumSnow(),
            precipitationType: WK2.PrecipitationType[item.precipitationType()],
        });
    }
    return data;
}

/**
 * 解码 daily forecast 产品表。 / Decode the daily forecast product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeForecastDaily(data) {
    const DailyForecastData = data;
    data = {
        metadata: decodeMetadata(DailyForecastData.metadata()),
        days: [],
    };
    for (let i = 0, daysLength = DailyForecastData.daysLength(); i < daysLength; i++) {
        const item = DailyForecastData.days(i);
        const day = {
            conditionCode: WK2.WeatherCondition[item.conditionCode()],
            forecastEnd: item.forecastEnd(),
            forecastStart: item.forecastStart(),
            humidityMax: item.humidityMax(),
            humidityMin: item.humidityMin(),
            maxUvIndex: item.maxUvIndex(),
            moonPhase: WK2.MoonPhase[item.moonPhase()],
            moonrise: item.moonrise(),
            moonset: item.moonset(),
            precipitationAmount: item.precipitationAmount(),
            precipitationAmountByType: [],
            precipitationChance: item.precipitationChance(),
            precipitationType: WK2.PrecipitationType[item.precipitationType()],
            snowfallAmount: item.snowfallAmount(),
            solarMidnight: item.solarMidnight(),
            solarNoon: item.solarNoon(),
            sunrise: item.sunrise(),
            sunriseCivil: item.sunriseCivil(),
            sunriseNautical: item.sunriseNautical(),
            sunriseAstronomical: item.sunriseAstronomical(),
            sunset: item.sunset(),
            sunsetCivil: item.sunsetCivil(),
            sunsetNautical: item.sunsetNautical(),
            sunsetAstronomical: item.sunsetAstronomical(),
            temperatureMax: item.temperatureMax(),
            temperatureMaxTime: item.temperatureMaxTime(),
            temperatureMin: item.temperatureMin(),
            temperatureMinTime: item.temperatureMinTime(),
            visibilityMax: item.visibilityMax(),
            visibilityMin: item.visibilityMin(),
            windGustSpeedMax: item.windGustSpeedMax(),
            windSpeedAvg: item.windSpeedAvg(),
            windSpeedMax: item.windSpeedMax(),
        };
        for (let j = 0, precipLength = item.precipitationAmountByTypeLength(); j < precipLength; j++) {
            const precipItem = item.precipitationAmountByType(j);
            day.precipitationAmountByType.push({
                expected: precipItem.expected(),
                expectedSnow: precipItem.expectedSnow(),
                maximumSnow: precipItem.maximumSnow(),
                minimumSnow: precipItem.minimumSnow(),
                precipitationType: WK2.PrecipitationType[precipItem.precipitationType()],
            });
        }
        const daytimeForecast = item.daytimeForecast();
        if (daytimeForecast) {
            day.daytimeForecast = {
                cloudCover: daytimeForecast.cloudCover(),
                cloudCoverHighAltPct: daytimeForecast.cloudCoverHighAltPct(),
                cloudCoverLowAltPct: daytimeForecast.cloudCoverLowAltPct(),
                cloudCoverMidAltPct: daytimeForecast.cloudCoverMidAltPct(),
                conditionCode: WK2.WeatherCondition[daytimeForecast.conditionCode()],
                forecastEnd: daytimeForecast.forecastEnd(),
                forecastStart: daytimeForecast.forecastStart(),
                humidity: daytimeForecast.humidity(),
                humidityMax: daytimeForecast.humidityMax(),
                humidityMin: daytimeForecast.humidityMin(),
                precipitationAmount: daytimeForecast.precipitationAmount(),
                precipitationAmountByType: [],
                precipitationChance: daytimeForecast.precipitationChance(),
                precipitationType: WK2.PrecipitationType[daytimeForecast.precipitationType()],
                snowfallAmount: daytimeForecast.snowfallAmount(),
                temperatureMax: daytimeForecast.temperatureMax(),
                temperatureMin: daytimeForecast.temperatureMin(),
                visibilityMax: daytimeForecast.visibilityMax(),
                visibilityMin: daytimeForecast.visibilityMin(),
                windDirection: daytimeForecast.windDirection(),
                windGustSpeedMax: daytimeForecast.windGustSpeedMax(),
                windSpeed: daytimeForecast.windSpeed(),
                windSpeedMax: daytimeForecast.windSpeedMax(),
                precipitationIntensityMax: daytimeForecast.precipitationIntensityMax(),
                perceivedPrecipitationIntensityMax: daytimeForecast.perceivedPrecipitationIntensityMax(),
                uvIndexMin: daytimeForecast.uvIndexMin(),
                uvIndexMax: daytimeForecast.uvIndexMax(),
                temperatureApparentMin: daytimeForecast.temperatureApparentMin(),
                temperatureApparentMax: daytimeForecast.temperatureApparentMax(),
                daylight: daytimeForecast.daylight(),
            };
            for (let j = 0, precipLength = daytimeForecast.precipitationAmountByTypeLength(); j < precipLength; j++) {
                const precipItem = daytimeForecast.precipitationAmountByType(j);
                day.daytimeForecast.precipitationAmountByType.push({
                    expected: precipItem.expected(),
                    expectedSnow: precipItem.expectedSnow(),
                    maximumSnow: precipItem.maximumSnow(),
                    minimumSnow: precipItem.minimumSnow(),
                    precipitationType: WK2.PrecipitationType[precipItem.precipitationType()],
                });
            }
        }
        const overnightForecast = item.overnightForecast();
        if (overnightForecast) {
            day.overnightForecast = {
                cloudCover: overnightForecast.cloudCover(),
                cloudCoverHighAltPct: overnightForecast.cloudCoverHighAltPct(),
                cloudCoverLowAltPct: overnightForecast.cloudCoverLowAltPct(),
                cloudCoverMidAltPct: overnightForecast.cloudCoverMidAltPct(),
                conditionCode: WK2.WeatherCondition[overnightForecast.conditionCode()],
                forecastEnd: overnightForecast.forecastEnd(),
                forecastStart: overnightForecast.forecastStart(),
                humidity: overnightForecast.humidity(),
                humidityMax: overnightForecast.humidityMax(),
                humidityMin: overnightForecast.humidityMin(),
                precipitationAmount: overnightForecast.precipitationAmount(),
                precipitationAmountByType: [],
                precipitationChance: overnightForecast.precipitationChance(),
                precipitationType: WK2.PrecipitationType[overnightForecast.precipitationType()],
                snowfallAmount: overnightForecast.snowfallAmount(),
                temperatureMax: overnightForecast.temperatureMax(),
                temperatureMin: overnightForecast.temperatureMin(),
                visibilityMax: overnightForecast.visibilityMax(),
                visibilityMin: overnightForecast.visibilityMin(),
                windDirection: overnightForecast.windDirection(),
                windGustSpeedMax: overnightForecast.windGustSpeedMax(),
                windSpeed: overnightForecast.windSpeed(),
                windSpeedMax: overnightForecast.windSpeedMax(),
                precipitationIntensityMax: overnightForecast.precipitationIntensityMax(),
                perceivedPrecipitationIntensityMax: overnightForecast.perceivedPrecipitationIntensityMax(),
                uvIndexMin: overnightForecast.uvIndexMin(),
                uvIndexMax: overnightForecast.uvIndexMax(),
                temperatureApparentMin: overnightForecast.temperatureApparentMin(),
                temperatureApparentMax: overnightForecast.temperatureApparentMax(),
                daylight: overnightForecast.daylight(),
            };
            for (let j = 0, precipLength = overnightForecast.precipitationAmountByTypeLength(); j < precipLength; j++) {
                const precipItem = overnightForecast.precipitationAmountByType(j);
                day.overnightForecast.precipitationAmountByType.push({
                    expected: precipItem.expected(),
                    expectedSnow: precipItem.expectedSnow(),
                    maximumSnow: precipItem.maximumSnow(),
                    minimumSnow: precipItem.minimumSnow(),
                    precipitationType: WK2.PrecipitationType[precipItem.precipitationType()],
                });
            }
        }
        const restOfDayForecast = item.restOfDayForecast();
        if (restOfDayForecast) {
            day.restOfDayForecast = {
                cloudCover: restOfDayForecast.cloudCover(),
                cloudCoverHighAltPct: restOfDayForecast.cloudCoverHighAltPct(),
                cloudCoverLowAltPct: restOfDayForecast.cloudCoverLowAltPct(),
                cloudCoverMidAltPct: restOfDayForecast.cloudCoverMidAltPct(),
                conditionCode: WK2.WeatherCondition[restOfDayForecast.conditionCode()],
                forecastEnd: restOfDayForecast.forecastEnd(),
                forecastStart: restOfDayForecast.forecastStart(),
                humidity: restOfDayForecast.humidity(),
                humidityMax: restOfDayForecast.humidityMax(),
                humidityMin: restOfDayForecast.humidityMin(),
                precipitationAmount: restOfDayForecast.precipitationAmount(),
                precipitationAmountByType: [],
                precipitationChance: restOfDayForecast.precipitationChance(),
                precipitationType: WK2.PrecipitationType[restOfDayForecast.precipitationType()],
                snowfallAmount: restOfDayForecast.snowfallAmount(),
                temperatureMax: restOfDayForecast.temperatureMax(),
                temperatureMin: restOfDayForecast.temperatureMin(),
                visibilityMax: restOfDayForecast.visibilityMax(),
                visibilityMin: restOfDayForecast.visibilityMin(),
                windDirection: restOfDayForecast.windDirection(),
                windGustSpeedMax: restOfDayForecast.windGustSpeedMax(),
                windSpeed: restOfDayForecast.windSpeed(),
                windSpeedMax: restOfDayForecast.windSpeedMax(),
                precipitationIntensityMax: restOfDayForecast.precipitationIntensityMax(),
                perceivedPrecipitationIntensityMax: restOfDayForecast.perceivedPrecipitationIntensityMax(),
                uvIndexMin: restOfDayForecast.uvIndexMin(),
                uvIndexMax: restOfDayForecast.uvIndexMax(),
                temperatureApparentMin: restOfDayForecast.temperatureApparentMin(),
                temperatureApparentMax: restOfDayForecast.temperatureApparentMax(),
                daylight: restOfDayForecast.daylight(),
            };
            for (let j = 0, precipLength = restOfDayForecast.precipitationAmountByTypeLength(); j < precipLength; j++) {
                const precipItem = restOfDayForecast.precipitationAmountByType(j);
                day.restOfDayForecast.precipitationAmountByType.push({
                    expected: precipItem.expected(),
                    expectedSnow: precipItem.expectedSnow(),
                    maximumSnow: precipItem.maximumSnow(),
                    minimumSnow: precipItem.minimumSnow(),
                    precipitationType: WK2.PrecipitationType[precipItem.precipitationType()],
                });
            }
        }
        data.days.push(day);
    }
    return data;
}

/**
 * 解码 hourly forecast 产品表。 / Decode the hourly forecast product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeForecastHourly(data) {
    const HourlyForecastData = data;
    data = {
        metadata: decodeMetadata(HourlyForecastData.metadata()),
        hours: [],
    };
    for (let i = 0, hoursLength = HourlyForecastData.hoursLength(); i < hoursLength; i++) {
        const item = HourlyForecastData.hours(i);
        data.hours.push({
            cloudCover: item.cloudCover(),
            cloudCoverHighAltPct: item.cloudCoverHighAltPct(),
            cloudCoverLowAltPct: item.cloudCoverLowAltPct(),
            cloudCoverMidAltPct: item.cloudCoverMidAltPct(),
            conditionCode: WK2.WeatherCondition[item.conditionCode()],
            daylight: item.daylight(),
            forecastStart: item.forecastStart(),
            humidity: item.humidity(),
            perceivedPrecipitationIntensity: item.perceivedPrecipitationIntensity(),
            precipitationAmount: item.precipitationAmount(),
            precipitationChance: item.precipitationChance(),
            precipitationIntensity: item.precipitationIntensity(),
            precipitationType: WK2.PrecipitationType[item.precipitationType()],
            pressure: item.pressure(),
            pressureTrend: WK2.PressureTrend[item.pressureTrend()],
            snowfallAmount: item.snowfallAmount(),
            snowfallIntensity: item.snowfallIntensity(),
            temperature: item.temperature(),
            temperatureApparent: item.temperatureApparent(),
            unknown20: item.unknown20(),
            temperatureDewPoint: item.temperatureDewPoint(),
            uvIndex: item.uvIndex(),
            visibility: item.visibility(),
            windDirection: item.windDirection(),
            windGust: item.windGust(),
            windSpeed: item.windSpeed(),
        });
    }
    return data;
}

/**
 * 解码 next-hour precipitation 产品表。 / Decode the next-hour precipitation product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeForecastNextHour(data) {
    const NextHourForecastData = data;
    data = {
        metadata: decodeMetadata(NextHourForecastData.metadata()),
        condition: [],
        forecastEnd: NextHourForecastData.forecastEnd(),
        forecastStart: NextHourForecastData.forecastStart(),
        minutes: [],
        summary: [],
    };
    for (let i = 0, conditionLength = NextHourForecastData.conditionLength(); i < conditionLength; i++) {
        const item = NextHourForecastData.condition(i);
        const condition = {
            beginCondition: WK2.ConditionType[item.beginCondition()],
            endCondition: WK2.ConditionType[item.endCondition()],
            endTime: item.endTime(),
            forecastToken: WK2.ForecastToken[item.forecastToken()],
            parameters: [],
            startTime: item.startTime(),
        };
        for (let j = 0, parametersLength = item.parametersLength(); j < parametersLength; j++) {
            const parameterItem = item.parameters(j);
            condition.parameters.push({
                date: parameterItem.date(),
                type: WK2.ParameterType[parameterItem.type()],
            });
        }
        data.condition.push(condition);
    }
    for (let i = 0, minutesLength = NextHourForecastData.minutesLength(); i < minutesLength; i++) {
        const item = NextHourForecastData.minutes(i);
        data.minutes.push({
            perceivedPrecipitationIntensity: item.perceivedPrecipitationIntensity(),
            precipitationChance: item.precipitationChance(),
            precipitationIntensity: item.precipitationIntensity(),
            startTime: item.startTime(),
        });
    }
    for (let i = 0, summaryLength = NextHourForecastData.summaryLength(); i < summaryLength; i++) {
        const item = NextHourForecastData.summary(i);
        data.summary.push({
            condition: WK2.PrecipitationType[item.condition()],
            endTime: item.endTime(),
            precipitationChance: item.precipitationChance(),
            precipitationIntensity: item.precipitationIntensity(),
            startTime: item.startTime(),
        });
    }
    return data;
}

/**
 * 解码 news 产品表。 / Decode the news product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeNews(data) {
    const NewsData = data;
    data = {
        metadata: decodeMetadata(NewsData.metadata()),
        placements: [],
    };
    for (let i = 0, placementsLength = NewsData.placementsLength(); i < placementsLength; i++) {
        const item = NewsData.placements(i);
        const placement = {
            articles: [],
            placement: WK2.PlacementType[item.placement()],
            priority: item.priority(),
        };
        for (let j = 0, articlesLength = item.articlesLength(); j < articlesLength; j++) {
            const articleItem = item.articles(j);
            const article = {
                alertIds: [],
                headlineOverride: articleItem.headlineOverride(),
                id: articleItem.id(),
                locale: articleItem.locale(),
                phenomena: [],
                supportedStorefronts: [],
            };
            for (let k = 0, alertIdsLength = articleItem.alertIdsLength(); k < alertIdsLength; k++) article.alertIds.push(decodeUuid(articleItem.alertIds(k)));
            for (let k = 0, phenomenaLength = articleItem.phenomenaLength(); k < phenomenaLength; k++) article.phenomena.push(articleItem.phenomena(k));
            for (let k = 0, supportedStorefrontsLength = articleItem.supportedStorefrontsLength(); k < supportedStorefrontsLength; k++) article.supportedStorefronts.push(articleItem.supportedStorefronts(k));
            placement.articles.push(article);
        }
        data.placements.push(placement);
    }
    return data;
}

/**
 * 解码 weather alerts 产品表。 / Decode the weather alerts product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeWeatherAlerts(data) {
    const WeatherAlertCollectionData = data;
    data = {
        metadata: decodeMetadata(WeatherAlertCollectionData.metadata()),
        alerts: [],
        detailsUrl: WeatherAlertCollectionData.detailsUrl(),
    };
    for (let i = 0, alertsLength = WeatherAlertCollectionData.alertsLength(); i < alertsLength; i++) {
        const item = WeatherAlertCollectionData.alerts(i);
        const alert = {
            areaId: item.areaId(),
            areaName: item.areaName(),
            attributionUrl: item.attributionUrl(),
            certainty: WK2.Certainty[item.certainty()],
            countryCode: item.countryCode(),
            description: item.description(),
            detailsUrl: item.detailsUrl(),
            effectiveTime: item.effectiveTime(),
            eventEndTime: item.eventEndTime(),
            eventOnsetTime: item.eventOnsetTime(),
            eventSource: item.eventSource(),
            expireTime: item.expireTime(),
            id: decodeUuid(item.id()),
            importance: WK2.ImportanceType[item.importance()],
            issuedTime: item.issuedTime(),
            phenomenon: item.phenomenon(),
            responses: [],
            severity: WK2.Severity[item.severity()],
            significance: WK2.SignificanceType[item.significance()],
            source: item.source(),
            token: item.token(),
            urgency: WK2.Urgency[item.urgency()],
            unknown23: item.unknown23(),
            unknown24: item.unknown24(),
            unknown25: item.unknown25(),
            unknown26: item.unknown26(),
        };
        //for (let j = 0; j < item.idLength(); j++) alert.id.push(item.id(j));
        //for (let j = 0; j < item.idLength(); j++) alert.id.push({ "lowBytes": item.id(j).lowBytes(), "highBytes": item.id(j).highBytes() });
        for (let j = 0, responsesLength = item.responsesLength(); j < responsesLength; j++) alert.responses.push(WK2.ResponseType[item.responses(j)]);
        data.alerts.push(alert);
    }
    return data;
}

/**
 * 解码 weather changes 产品表。 / Decode the weather changes product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeWeatherChanges(data) {
    const WeatherChangesData = data;
    data = {
        metadata: decodeMetadata(WeatherChangesData.metadata()),
        changes: [],
        forecastEnd: WeatherChangesData.forecastEnd(),
        forecastStart: WeatherChangesData.forecastStart(),
    };
    for (let i = 0, changesLength = WeatherChangesData.changesLength(); i < changesLength; i++) {
        const item = WeatherChangesData.changes(i);
        const change = {
            dayPrecipitationChange: WK2.Direction[item.dayPrecipitationChange()],
            forecastEnd: item.forecastEnd(),
            forecastStart: item.forecastStart(),
            maxTemperatureChange: WK2.Direction[item.maxTemperatureChange()],
            minTemperatureChange: WK2.Direction[item.minTemperatureChange()],
            nightPrecipitationChange: WK2.Direction[item.nightPrecipitationChange()],
        };
        data.changes.push(change);
    }
    return data;
}

/**
 * 解码 historical comparisons 产品表。 / Decode the historical comparisons product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeHistoricalComparisons(data) {
    const HistoricalComparisonsData = data;
    data = {
        metadata: decodeMetadata(HistoricalComparisonsData.metadata()),
        comparisons: [],
    };
    for (let i = 0, comparisonsLength = HistoricalComparisonsData.comparisonsLength(); i < comparisonsLength; i++) {
        const item = HistoricalComparisonsData.comparisons(i);
        const comparison = {
            baselineStartDate: item.baselineStartDate(),
            baselineType: item.baselineType(),
            baselineValue: item.baselineValue(),
            condition: WK2.ComparisonType[item.condition()],
            currentValue: item.currentValue(),
            deviation: WK2.Deviation[item.deviation()],
        };
        data.comparisons.push(comparison);
    }
    return data;
}

/**
 * 解码 location info 产品表。 / Decode the location info product table.
 * @param {object} data - 生成的表实例 / Generated table instance.
 * @returns {object} 业务对象 / Payload.
 */
function decodeLocationInfo(data) {
    const LocationInfoData = data;
    data = {
        metadata: decodeMetadata(LocationInfoData.metadata()),
        countryCode: LocationInfoData.countryCode(),
        preciseName: LocationInfoData.preciseName(),
        primaryName: LocationInfoData.primaryName(),
        timeZone: LocationInfoData.timeZone(),
    };
    return data;
}

/**
 * 编码产品元数据子表；缺失时返回 0（不写入）。 / Encode the metadata child table; returns 0 when absent.
 * @param {import("flatbuffers").Builder} builder - FlatBuffer 构建器 / FlatBuffer builder.
 * @param {object} [metadata] - 元数据对象 / Metadata payload.
 * @returns {number} 子表偏移 / Table offset.
 */
function encodeMetadata(builder, metadata) {
    if (!metadata) return 0;
    return WK2.Metadata.createMetadata(
        builder,
        builder.createString(metadata.attributionUrl),
        metadata.expireTime,
        builder.createString(metadata.language),
        metadata.latitude,
        metadata.longitude,
        builder.createString(metadata.providerLogo),
        builder.createString(metadata.providerName),
        metadata.readTime,
        metadata.reportedTime,
        metadata.temporarilyUnavailable,
        WK2.SourceType[metadata.sourceType],
        metadata.unknown11,
        metadata.unknown12,
        metadata.unknown13,
        metadata.unknown14,
        metadata.unknown15,
    );
}

/**
 * 解码产品元数据子表；缺失时返回 undefined。 / Decode the metadata child table; returns undefined when absent.
 * @param {object} [data] - 生成的元数据表实例 / Generated metadata table instance.
 * @returns {object|undefined} 元数据对象 / Metadata payload.
 */
function decodeMetadata(data) {
    if (!data) return undefined;
    data = {
        attributionUrl: data.attributionUrl(),
        expireTime: data.expireTime(),
        language: data.language(),
        latitude: data.latitude(),
        longitude: data.longitude(),
        providerLogo: data.providerLogo(),
        providerName: data.providerName(),
        readTime: data.readTime(),
        reportedTime: data.reportedTime(),
        temporarilyUnavailable: data.temporarilyUnavailable(),
        sourceType: WK2.SourceType[data.sourceType()],
        // 与 encodeMetadata 回写的 unknown11–unknown15 对齐，避免解码后编码静默归零；
        // 可选调用兼容不含这些字段的生成代码。
        unknown11: data.unknown11?.(),
        unknown12: data.unknown12?.(),
        unknown13: data.unknown13?.(),
        unknown14: data.unknown14?.(),
        unknown15: data.unknown15?.(),
    };
    return data;
}
